// What the chart can be coloured by. Each has its own eight steps: strong and
// dark by day, light by night. `tint` says how much of the colour the chart
// itself takes at that step, so what doesn't matter stays off it.

import { WEATHER_COLORS, type WeatherColors } from "../../core/style/colors";
import type { ColorStop } from "./windGpu";
import { formatWindSpeed, type WindUnit } from "./units";
import type { FieldId } from "../../core/weatherSettings";
import type { LineSpec } from "./lines";
import type { Forecast } from "./packed";

export type { FieldId };

interface Step {
  at: number;
  day: string;
  night: string;
  tint: number;
}

export interface FieldDef {
  id: FieldId;
  label: string;
  /** The plane with its values; the wind's come from its two components. */
  plane: string;
  /** What moves over it: streaks along the wind, crests along the waves. */
  motion: "wind" | "waves" | "none";
  /** Why the chart may show no colour. */
  note?: string;
  /** Lines of equal value, by the height of the area in degrees. */
  lines?: (span: number) => LineSpec;
  steps: readonly Step[];
  /** A value with its unit, and the unit alone for the legend. */
  format: (value: number, wind: WindUnit) => string;
  unit: (wind: WindUnit) => string;
}

/** Each step's value and tint; its colours are in the palette. */
const steps = (colors: WeatherColors, rows: readonly (readonly [number, number])[]): Step[] =>
  rows.map(([at, tint], i) => ({ at, day: colors[i]![0], night: colors[i]![1], tint }));

/** Follows the Beaufort scale. */
const WIND = steps(WEATHER_COLORS.wind, [[0, 0.2], [4, 0.7], [7, 1], [10, 1], [13, 1.1], [17, 1.2], [22, 1.3], [30, 1.4]]);

const speed = (v: number, wind: WindUnit) => formatWindSpeed(v, wind);
const speedUnit = (wind: WindUnit) => (wind === "kn" ? "kn" : "m/s");

export const FIELDS: readonly FieldDef[] = [
  { id: "wind", label: "Wind", plane: "wind_u", motion: "wind", steps: WIND, format: speed, unit: speedUnit },
  { id: "gust", label: "Gusts", plane: "gust", motion: "wind", steps: WIND, format: speed, unit: speedUnit },
  {
    id: "waves",
    label: "Waves",
    plane: "wave_height",
    motion: "waves",
    steps: steps(WEATHER_COLORS.waves, [[0, 0.2], [0.5, 0.7], [1, 1], [1.5, 1], [2, 1.1], [3, 1.2], [4, 1.3], [6, 1.4]]),
    format: (v) => `${v.toFixed(1)} m`,
    unit: () => "m",
  },
  {
    id: "rain",
    label: "Rain",
    plane: "rain",
    note: "No colour where it stays dry.",
    motion: "none",
    steps: steps(WEATHER_COLORS.rain, [[0, 0], [0.2, 1.2], [0.5, 2], [1, 2.4], [2, 2.6], [4, 2.8], [8, 3], [15, 3.2]]),
    format: (v) => `${v.toFixed(1)} mm/h`,
    unit: () => "mm/h",
  },
  {
    id: "visibility",
    label: "Visibility",
    plane: "visibility",
    note: "No colour where you can see far.",
    motion: "none",
    steps: steps(WEATHER_COLORS.visibility, [[0, 3.6], [1, 3.2], [2, 2.8], [4, 2.4], [7, 1.8], [10, 1], [20, 0.2], [40, 0]]),
    format: (v) => (v >= 40 ? "over 40 km" : `${v < 10 ? v.toFixed(1) : Math.round(v)} km`),
    unit: () => "km",
  },
  {
    id: "temperature",
    label: "Temp",
    plane: "temperature",
    motion: "none",
    lines: () => ({ every: 2, main: 2 }),
    steps: steps(WEATHER_COLORS.temperature, [[-10, 1.4], [0, 1.4], [5, 1.4], [10, 1.4], [15, 1.4], [20, 1.4], [25, 1.4], [32, 1.4]]),
    format: (v) => `${Math.round(v) || 0} °C`,
    unit: () => "°C",
  },
  {
    id: "pressure",
    label: "Pressure",
    plane: "pressure",
    motion: "none",
    // Every 4 hPa as on a weather map; closer lines between on a small area,
    // where that would leave one or two.
    lines: (span) => ({ every: span > 14 ? 4 : span > 6 ? 2 : 1, main: 4, extremes: true }),
    steps: steps(WEATHER_COLORS.pressure, [[970, 0], [980, 0], [990, 0], [1000, 0], [1010, 0], [1020, 0], [1030, 0], [1040, 0]]),
    format: (v) => `${Math.round(v)} hPa`,
    unit: () => "hPa",
  },
];

export const fieldById = (id: string): FieldDef => FIELDS.find((f) => f.id === id) ?? FIELDS[0]!;

/** What a downloaded forecast can show. */
export const fieldsOf = (fc: Forecast): readonly FieldDef[] => FIELDS.filter((f) => fc.planes.has(f.plane));

export const stepColor = (s: Step, dark: boolean): string => (dark ? s.night : s.day);

/** Where a value lies on its field's scale, 0–1: what the texture carries. */
export function onScale(field: FieldDef, value: number): number {
  const lo = field.steps[0]!.at;
  const hi = field.steps[field.steps.length - 1]!.at;
  return Math.max(0, Math.min(1, (value - lo) / (hi - lo)));
}

const channels = (hex: string): [number, number, number] => {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

/** How strongly the colours tint the chart itself: enough to tell strong from
 * light, not enough to hide depths or lights. */
const WASH = { day: 0.12, night: 0.12 };

/** How each kind of movement is drawn (./windGpu.ts). */
const STREAKS = { share: 1, crest: false, size: 2.5, fade: 0.95 };
const CRESTS = { share: 0.4, crest: true, size: 18, fade: 0.7 };
const STILL = { ...STREAKS, share: 0 };

export const strokeOf = (field: FieldDef) =>
  field.motion === "wind" ? STREAKS : field.motion === "waves" ? CRESTS : STILL;

export const rampOf = (field: FieldDef, dark: boolean): ColorStop[] =>
  field.steps.map((s) => ({
    at: onScale(field, s.at),
    rgb: channels(stepColor(s, dark)),
    tint: s.tint * (dark ? WASH.night : WASH.day),
  }));
