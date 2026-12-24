/**
 * THE PROOF (frontend half): adding the POI feature is one `defineFeature`, and
 * it surfaces in every registry projection with no other wiring. `createPoi()`
 * returns one `AppFeature`; the `feature*` collectors (chrome/feature.ts) then
 * pull its overlay and provider into the overlay list and the info-panel
 * providers. POIs are always on, so it contributes no `Setting`.
 */

import { describe, expect, test } from "bun:test";
import { createRoot } from "solid-js";
import {
  featureDatasetParams,
  featureOverlays,
  featureProviders,
  featureSettings,
  type AppFeature,
} from "../../core/chrome/feature";
import PoiDatasetParams from "./DatasetParams";
import { createPoi } from "./index";

/** Build the feature under an owner (its catalog uses createSignal/onCleanup),
 * with the network fetch stubbed away. */
function poiFeature(): AppFeature {
  return createRoot(() => createPoi({ fetch: async () => [] }).feature);
}

describe("the one defineFeature surfaces in every projection", () => {
  test("kernel feature id is 'poi'", () => {
    expect(poiFeature().core.id).toBe("poi");
  });

  test("contributes exactly one overlay and provider, and no device setting", () => {
    const features = [poiFeature()];
    expect(featureOverlays(features).map((o) => o.id)).toEqual(["poi"]);
    expect(featureProviders(features).map((p) => p.id)).toEqual(["poi"]);
    expect(featureSettings(features)).toEqual([]);
  });

  test("registers the POI dataset params form (the source picker)", () => {
    expect(featureDatasetParams([poiFeature()])).toEqual({ poi: PoiDatasetParams });
  });
});
