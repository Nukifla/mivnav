// What a screen shows of the weather (`ChartSettings.weather`). Its own module,
// so the settings can name it without the weather view (features/weather).

/** Everything the chart can show (features/weather/fields.ts). */
export const FIELD_IDS = ["wind", "gust", "waves", "rain", "visibility", "temperature", "pressure"] as const;

export type FieldId = (typeof FIELD_IDS)[number];

const isField = (id: unknown): id is FieldId => (FIELD_IDS as readonly unknown[]).includes(id);

export interface WeatherSettings {
  /** Keep the forecast on the chart when the view is closed. */
  keepWind: boolean;
  /** Move even though the device asks for less motion (Android can do that in
   * battery saver too). */
  motion: boolean;
  /** What the view shows. */
  show: FieldId;
}

export const DEFAULT_WEATHER: WeatherSettings = { keepWind: false, motion: false, show: "wind" };

/** Coerced field by field; keys of the old view are dropped. */
export function coerceWeatherSettings(blob: unknown): WeatherSettings {
  const raw = (blob !== null && typeof blob === "object" ? blob : {}) as Record<string, unknown>;
  return {
    keepWind: typeof raw.keepWind === "boolean" ? raw.keepWind : DEFAULT_WEATHER.keepWind,
    motion: typeof raw.motion === "boolean" ? raw.motion : DEFAULT_WEATHER.motion,
    show: isField(raw.show) ? raw.show : DEFAULT_WEATHER.show,
  };
}
