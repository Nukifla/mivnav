// User settings that feed the style generator. They live only in style
// expressions, so changing them never refetches tiles. The AIS block at the
// bottom feeds the SignalK overlay instead. S57Object.cpp and the bShow… names
// are ochartsng's (GPLv2).

import { DEFAULT_WEATHER, type WeatherSettings } from "../weatherSettings";
import type { Palette } from "./colors";
import { DEFAULT_ENC_GROUPS, type EncGroupsState } from "./encGroups";

// The layer fields (`FIXED_LAYERS` in ./look.ts) are fixed for the whole app;
// the defaults here are only what a style built without them gets.
export interface ChartSettings {
  /**
   * Which colour table the chart draws from. One field: it picks the table and,
   * via `data-palette`, the colours of the app around it. Per-device, instant,
   * never a tile refetch.
   */
  palette: Palette;
  /**
   * Safety contour depth in metres (S52_MAR_SAFETY_CONTOUR): drives the
   * SEABED01 depth-shade ramp, the DEPCNT02 safety-contour highlight and the
   * hazard isolated-danger predicate (UDWHAZ03 shape).
   */
  safetyContour: number;
  /**
   * Safety depth in metres (S-52 SAFETY_DEPTH), emphasizes shallow soundings.
   * Distinct from `safetyContour` per S-52 SNDFRM02 (ochartsng conflates the
   * two): changing the contour must not recolor soundings.
   */
  safetyDepth: number;
  /** Shallow contour depth in metres (S52_MAR_SHALLOW_CONTOUR). */
  shallowDepth: number;
  /** Deep contour depth in metres (S52_MAR_DEEP_CONTOUR). */
  deepDepth: number;
  /**
   * Uniform `icon-size` multiplier for ATON symbol layers
   * (buoys/beacons/topmarks/daymarks/lights), not hazard symbols. 1 is
   * MapLibre's own default.
   */
  atonIconScale: number;
  /**
   * Uniform `icon-size` multiplier for the own-ship symbol (and its heading
   * stick, so the stick still clears the bow). AIS targets are unaffected.
   * Carried in the scene as a feature property; see `ownFeatures`.
   */
  ownShipScale: number;
  /** Master text toggle (S-52 "show text"). */
  showText: boolean;
  /** Buoy/beacon name labels (ochartsng bShowAtonText). */
  showAtonText: boolean;
  /**
   * Show lights at all; overrides display category in the reference
   * (S57Object.cpp:647-649). Also gates the sector-arc custom layer.
   */
  showLights: boolean;
  /** Light description strings (LITDSN). */
  showLightDescriptions: boolean;
  /**
   * OSM basemap, extracted server-side from Protomaps. On by default; needs no
   * internet once baked.
   */
  showOsmBase: boolean;
  /** OpenSeaMap seamark raster overlay. Off by default: duplicates the
   * S-52 aids-to-navigation symbology and needs internet. */
  showOpenSeaMap: boolean;
  /**
   * OSM POI overlay (marinas, fuel, harbourmaster …), served from the server's
   * own pre-baked PMTiles (`features/poi`). Off by default like OpenSeaMap.
   */
  showPois: boolean;
  /** Visibility of each plugin map layer (src/plugins.ts), by the layer's
   * own id. Absent = the plugin's default. */
  pluginLayers: Readonly<Record<string, boolean>>;
  /**
   * Let the OSM basemap show through the chart's land: the LANDA fill becomes a
   * translucent wash, not a hole (LNDARE is DISPLAYBASE and must stay
   * unmistakable with no tile). Off by default: it dilutes the colour.
   */
  showOsmOnLand: boolean;
  /**
   * Satellite/aerial imagery wash, drawn over the base chart, blended by
   * `satelliteOpacity`. Off by default, and then no imagery source is added at
   * all, so MapLibre requests zero tiles.
   */
  showSatellite: boolean;
  /**
   * Which imagery source to draw from: an opaque id from `GET
   * /api/satellite/sources`, never parsed here. Empty string = auto (the
   * backend's baked-first order); a stale id falls back to auto.
   */
  satelliteSource: string;
  /** Imagery wash opacity (0-1). The default 0.75 leaves the marks legible. */
  satelliteOpacity: number;
  /**
   * The vessel's past track (`features/track`), read from SignalK's History
   * API; exists only if the SignalK server runs a history plugin. Off by
   * default: no request without one.
   */
  showTrack: boolean;
  /**
   * How far back the track reaches, in hours: a display choice, not a retention
   * policy (nothing here stores the track).
   */
  trackHours: number;
  /**
   * Notices to Mariners overlay (`features/notices`): Danish EfS/NW from the
   * backend's Niord snapshot, which works offline. On by default, as safety
   * information. Off adds no source, no layer and no status poll.
   */
  showNotices: boolean;
  /** Per-family filters under `showNotices` (the Notices settings section). */
  noticesWarnings: boolean; // NW — coastal + local navigational warnings
  noticesTemporary: boolean; // NM T
  noticesPreliminary: boolean; // NM P
  noticesPermanent: boolean; // NM permanent — chart corrections
  /**
   * Firing exercises and the permanent firing areas (grey outline when not
   * firing today, red hatched when they are), under one toggle.
   */
  noticesFiring: boolean;
  /**
   * Draw notices whose event windows are all over but which are still
   * published. Off by default: they are stale.
   */
  noticesShowEnded: boolean;
  /**
   * Each plugin's own settings slice, by the plugin's key; opaque here
   * (`core/pluginSettings.ts`).
   */
  pluginSettings: Readonly<Record<string, unknown>>;
  /** The weather view: what it shows, and whether that stays on the chart. */
  weather: WeatherSettings;

  /**
   * Per-ENC-group visibility + opacity (`style/encGroups.ts`). Opacity
   * multiplies into the generated style; a group at opacity 1 + visible changes
   * nothing.
   */
  encGroups: EncGroupsState;

  /**
   * Master on/off for other vessels' AIS/SignalK targets. Own ship
   * (`ownShipOverlay`) is a separate always-on overlay. On by default.
   */
  showAisTargets: boolean;
  /**
   * Length of the course/speed predictor vector, in minutes of travel at
   * current SOG, so two vessels' vectors are directly comparable. 60 is the
   * plotting-sheet convention: a one-hour vector's length is the speed.
   */
  predictorMinutes: number;
  /**
   * Draw the true-heading stick (bow direction) as well as the predictor. On by
   * default: heading vs COG shows the leeway/tide.
   */
  showHeadingLine: boolean;

  /**
   * Draw a faded "ghost" copy of each AIS target at its dead-reckoned position,
   * extrapolated along COG/SOG by the time since last received. Its guards are
   * in `ghostPosition`.
   */
  showAisGhost: boolean;

  /** Colour AIS targets by collision risk and draw CPA geometry for
   * dangerous ones. Off falls back to one neutral colour for every target. */
  showAisRisk: boolean;
  /**
   * Wind-speed display unit, global across wind readouts (instruments,
   * plugins), toggled by tapping a wind value. m/s by default.
   */
  windUnit: "ms" | "kn";
  /**
   * Hold a Screen Wake Lock while the chart is visible (`core/wakeLock.ts`), so
   * the screen doesn't dim/lock at the helm. On by default; silently a no-op
   * where the browser can't (plain-http origins included).
   */
  keepScreenOn: boolean;

  // The collision settings (thresholds, off/show/tell, sound) are not here:
  // they are server config (`collision.*`, core/collisionSettings.ts), the same
  // on every screen.
}

/**
 * Defaults for a sailing boat (S-52's own 30m safety default is tuned for
 * ships).
 */
export const DEFAULT_SETTINGS: ChartSettings = {
  // The day theme. Not a guess from prefers-color-scheme, which says nothing
  // about the light on deck. The S-52 day table has the id `day` and is offered
  // as "S52-Day"; ids are the persistence key.
  palette: "paper2",
  // The three blue depth bands the Depth settings show as "levels": 0-2 m, 2-4
  // m, 4-6 m, white beyond, with the safety contour on the 4 m edge.
  safetyContour: 4,
  safetyDepth: 4,
  shallowDepth: 2,
  deepDepth: 6,
  atonIconScale: 1, // native symbol pixel size
  ownShipScale: 1, // the 18×40 px hull as drawn
  showText: true,
  showAtonText: true,
  showLights: true,
  showLightDescriptions: true,
  showOsmBase: true,
  showOpenSeaMap: false,
  showPois: false,
  pluginLayers: {},
  showOsmOnLand: true,
  showSatellite: false,
  satelliteSource: "", // AUTO: baked set if any, else first online source
  satelliteOpacity: 0.75, // a wash over the base chart, not a full cover
  showTrack: false, // no request unless turned on
  trackHours: 6, // a passage-length window, not a retention policy
  showNotices: true, // safety information, so on
  noticesWarnings: true,
  noticesTemporary: true,
  noticesPreliminary: true,
  noticesPermanent: true, // Q3: on, violet
  noticesFiring: true,
  noticesShowEnded: false, // Q5: ended-but-published notices hidden
  pluginSettings: {},
  weather: DEFAULT_WEATHER,
  encGroups: DEFAULT_ENC_GROUPS, // all groups shown, opaque — byte-identical style

  showAisTargets: true, // preserves the previous always-on behaviour
  predictorMinutes: 30,
  showHeadingLine: true,
  showAisGhost: true, // dead-reckoned ghost target
  showAisRisk: true,
  windUnit: "ms",
  keepScreenOn: true, // a chart plotter that sleeps mid-passage is useless
};

/**
 * Contour depths normalized so shallow <= safety <= deep, as S-52 keeps the
 * four depth shades ordered when the safety contour changes.
 */
export function normalizedContours(s: ChartSettings): {
  shallow: number;
  safety: number;
  deep: number;
} {
  return {
    shallow: Math.min(s.shallowDepth, s.safetyContour),
    safety: s.safetyContour,
    deep: Math.max(s.deepDepth, s.safetyContour),
  };
}
