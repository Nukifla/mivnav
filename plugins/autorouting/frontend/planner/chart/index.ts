// The planner on the chart: what is drawn (overlay.ts at rest, live.ts while
// something moves), what hands do (gestures.ts), when the camera moves.

import type { Map as MLMap } from "maplibre-gl";
import { createSignal, onCleanup } from "solid-js";
import type { Overlay } from "../../../../../frontend/src/core/layers/overlay";
import type { PlannerCtx } from "../ctx";
import { createAim, type Aim } from "./aim";
import { createCamera } from "./camera";
import { attachGestures } from "./gestures";
import { createLive } from "./live";
import { createPlanOverlay } from "./overlay";

export interface PlannerChart {
  /** For the plugin's feature. */
  readonly overlay: Overlay;
  /** Once, from the plugin's `attachMap` (under MapView's owner). */
  attachMap(map: MLMap): void;
}

export function createPlannerChart(ctx: PlannerCtx): PlannerChart {
  const [over, setOver] = createSignal<number | null>(null);
  const [aim, setAim] = createSignal<Aim | null>(null);
  const plan = createPlanOverlay(ctx, over, () => aim()?.active() ?? false);
  return {
    overlay: plan.overlay,
    attachMap(map) {
      const live = createLive(map, ctx, plan);
      const pointing = createAim(ctx, () => live);
      setAim(() => pointing);
      attachGestures(map, ctx, { live, aim: pointing, camera: createCamera(map, ctx), setOver });
      onCleanup(() => {
        setAim(null);
        live.dispose();
      });
    },
  };
}
