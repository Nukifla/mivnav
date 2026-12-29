// The planner on the chart: what is drawn (overlay.ts at rest, live.ts while
// something moves), what hands do (gestures.ts), when the camera moves.

import type { Map as MLMap } from "maplibre-gl";
import { createSignal, onCleanup } from "solid-js";
import type { Overlay } from "../../../../core/layers/overlay";
import type { PlannerCtx } from "../ctx";
import { createAim, type Aim } from "./aim";
import { attachBoat } from "./boat";
import { createCamera } from "./camera";
import { attachGestures } from "./gestures";
import { createLive } from "./live";
import { createPlanOverlay } from "./overlay";
import { attachWeather } from "../weather/draw";

export interface PlannerChart {
  /** For the feature. */
  readonly overlay: Overlay;
  /** Once, from the feature's `attachMap` (under MapView's owner). */
  attachMap(map: MLMap): void;
}

export function createPlannerChart(ctx: PlannerCtx): PlannerChart {
  const [over, setOver] = createSignal<number | null>(null);
  const [aim, setAim] = createSignal<Aim | null>(null);
  const plan = createPlanOverlay(ctx, over, () => aim()?.active() ?? false);
  return {
    overlay: plan.overlay,
    attachMap(map) {
      attachWeather(map, ctx);
      attachBoat(map, ctx, over);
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
