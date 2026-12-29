// The weather view: ECMWF forecasts for areas the sailor picks, downloaded
// small and drawn by the screen itself. The backend half is
// mivnav/features/weather. See docs/weather/weather-areas.md.

import type { Map as MLMap } from "maplibre-gl";
import { createEffect, createMemo, createSignal, type Accessor, type Component, type JSX } from "solid-js";
import { defineFeature, type AppFeature } from "../../core/chrome/feature";
import { askedForecast, type ForecastKind } from "../../core/forecastView";
import { prefersReducedMotion } from "../../core/media";
import type { ChartSettings } from "../../core/style/settings";
import type { FieldId, WeatherSettings } from "../../core/weatherSettings";
import { isDarkPalette } from "./theme";
import ForecastSheet from "./ForecastSheet";
import { FORECAST_LAYER_ID } from "./flowLayer";
import { attachForecastMap, createForecastOverlay, FORECAST_OVERLAY_ID } from "./map";
import { createForecastModel, FORECAST_MODE_ID } from "./model";

export { FORECAST_MODE_ID, FORECAST_OVERLAY_ID };

const FIELD_OF: Record<ForecastKind, FieldId> = { wind: "wind", gust: "gust", wave: "waves", temp: "temperature" };

export interface WeatherDeps {
  settings: Accessor<ChartSettings>;
  setSettings: (fn: (s: ChartSettings) => ChartSettings) => void;
  /** Swap the global wind unit (m/s ⇄ kn). */
  toggleWindUnit: () => void;
  /** The chart-mode state; `active` is not there yet during set-up. */
  modes: { active: Accessor<string | null>; leave: () => void };
}

export interface WeatherView {
  features: readonly AppFeature[];
  /** Once the map exists, under MapView's owner. */
  attachMap: (map: MLMap) => { view: () => JSX.Element; bandLayerIds: (overlayId: string) => readonly string[] };
  Sheet: Component;
}

export function createWeatherView(deps: WeatherDeps): WeatherView {
  const shown = () => deps.settings().weather;
  const patch = (p: Partial<WeatherSettings>) => deps.setSettings((s) => ({ ...s, weather: { ...s.weather, ...p } }));
  // The app's modes exist only once every feature is set up, so nothing here
  // may read them right away: effects run after that, a memo would not.
  const [active, setActive] = createSignal(false);
  createEffect(() => setActive(deps.modes.active() === FORECAST_MODE_ID));
  const keep = createMemo(() => shown().keepWind);
  const setKeep = (keepWind: boolean) => patch({ keepWind });
  // Another part of the app says what to show and when; this view goes first.
  const asked = () => (active() ? null : askedForecast());
  const [wanted, setWanted] = createSignal(false);
  createEffect(() => setWanted(active() || (asked() ? asked()!.kind !== null : keep())));
  const dark = createMemo(() => isDarkPalette(deps.settings().palette));
  const { model, mode } = createForecastModel({
    wanted,
    picked: () => {
      const kind = asked()?.kind;
      return kind ? FIELD_OF[kind] : shown().show;
    },
    asked: () => {
      const a = asked();
      return a && a.atMs / 1000;
    },
    setPicked: (show) => patch({ show }),
  });
  const still = () => prefersReducedMotion() && !shown().motion;
  const [failure, setFailure] = createSignal("");
  model.bindExit(() => deps.modes.leave());
  return {
    features: [
      defineFeature({
        id: FORECAST_OVERLAY_ID,
        modes: [mode],
        overlay: createForecastOverlay(model, active),
        overlayControls: () => [
          { id: FORECAST_OVERLAY_ID, label: "Weather", visible: () => active() || keep(), setVisible: setKeep },
        ],
      }),
    ],
    attachMap: (map) => ({
      view: attachForecastMap(map, { model, settings: deps.settings, active, wanted, dark, still, onFail: setFailure }),
      bandLayerIds: (id) => (id === FORECAST_OVERLAY_ID ? [FORECAST_LAYER_ID] : []),
    }),
    Sheet: () =>
      ForecastSheet({
        model,
        active,
        unit: () => deps.settings().windUnit,
        toggleUnit: deps.toggleWindUnit,
        dark,
        keep,
        setKeep,
        still,
        move: () => patch({ motion: true }),
        failure,
      }),
  };
}
