// The four themes of the menu, and the layers. Which layers the chart draws,
// how strong and in what order is fixed here (user, 2026-12-24: "it should be
// hard coded"); no switch, command, profile or stored setting changes it.

import type { Palette } from "./colors";
import { DEFAULT_ENC_GROUPS } from "./encGroups";
import type { ChartSettings } from "./settings";

export type ThemeId = "day" | "dusk" | "night" | "satellite";

const DAY: Palette = "modern-paper-2";

/** Satellite is Day with the imagery on: there is no dimmed one. */
export const THEMES: readonly { id: ThemeId; label: string; title: string; palette: Palette }[] = [
  { id: "day", label: "Day", title: "Full-brightness colours", palette: DAY },
  { id: "dusk", label: "Dusk", title: "Dimmed blue for twilight", palette: "modern-paper-2-night-dim" },
  { id: "night", label: "Night", title: "Red, keeps your eyes used to the dark", palette: "modern-paper-2-night-red" },
  { id: "satellite", label: "Satellite", title: "Aerial pictures under the depths and marks", palette: DAY },
];

/** Bottom to top. */
export const LAYER_ORDER: readonly string[] = [
  "osm",
  "enc:fills",
  "satellite",
  "enc:lines",
  "enc:soundings",
  "track",
  "enc:aids",
  "openseamap",
  "notices",
  "poi",
];

/** Where a plugin's layer goes: over the chart, under what is drawn on it. */
const PLUGINS_UNDER = "openseamap";

/** The whole order, with the plugins' layers in it. */
export const layerOrder = (plugins: readonly string[]): string[] =>
  LAYER_ORDER.flatMap((id) =>
    id === PLUGINS_UNDER ? [...plugins.filter((p) => !LAYER_ORDER.includes(p)), id] : [id],
  );

const NO_CHOICES: ChartSettings["pluginLayers"] = {};

export const FIXED_LAYERS = {
  showOsmBase: true,
  showOpenSeaMap: false,
  showPois: true,
  showNotices: true,
  showTrack: true,
  showOsmOnLand: true,
  showAisTargets: true,
  showAisRisk: true,
  showHeadingLine: true,
  showAisGhost: true,
  showText: true,
  showAtonText: true,
  showLights: true,
  showLightDescriptions: true,
  satelliteOpacity: 0.75,
  encGroups: DEFAULT_ENC_GROUPS,
  pluginLayers: NO_CHOICES,
} satisfies Partial<ChartSettings>;

/** What the app draws from: the stored settings with the layers fixed. */
export const withFixedLayers = (s: ChartSettings): ChartSettings => ({
  ...s,
  ...FIXED_LAYERS,
  showSatellite: s.showSatellite && s.palette === DAY,
});

/** The theme in use, "" with one of the others from Settings. */
export const themeOf = (s: Pick<ChartSettings, "palette" | "showSatellite">): ThemeId | "" =>
  s.palette === DAY && s.showSatellite
    ? "satellite"
    : (THEMES.find((t) => t.id !== "satellite" && t.palette === s.palette)?.id ?? "");

export const themePatch = (id: ThemeId): Pick<ChartSettings, "palette" | "showSatellite"> => ({
  palette: THEMES.find((t) => t.id === id)!.palette,
  showSatellite: id === "satellite",
});
