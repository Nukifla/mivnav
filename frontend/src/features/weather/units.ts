// Wind speed and direction as the sailor reads them.

/** Wind-speed display unit — see ChartSettings.windUnit. */
export type WindUnit = "ms" | "kn";

const MS_TO_KN = 1.94384;

/** Format a wind speed (stored in m/s) in the chosen unit. */
export function formatWindSpeed(ms: number, unit: WindUnit): string {
  if (!Number.isFinite(ms)) return "—";
  return unit === "kn" ? `${Math.round(ms * MS_TO_KN)} kn` : `${Math.round(ms)} m/s`;
}

const COMPASS = [
  "N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
  "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW",
];

/** 16-point compass name of a bearing in degrees. */
export function cardinal(deg: number): string {
  const i = Math.round((((deg % 360) + 360) % 360) / 22.5) % 16;
  return COMPASS[i]!;
}
