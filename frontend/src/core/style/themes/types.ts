// The shape one theme fills in: `backend/mivnav/features/themes/data/*.json`,
// served by `GET /api/themes`.

import type { S52Colors } from "../s52Tables.generated";
import type { Palette } from "../colors";
import type { IconRoleColors } from "./iconRoles";
import type { DerivedIconRole } from "./derivedIcons";

export interface RouteOverlayColors {
  route: string;
  accent: string;
  halo: string;
  target: string;
}

export interface OverlayColors {
  accent: string;
  halo: string;
  markerHalo: string;
}

export interface PoiColors {
  marina: string;
  fuel: string;
  harbourmaster: string;
  other: string;
  label: string;
}

/**
 * Notices to Mariners overlay (`features/notices`), Danish EfS/NW from Niord.
 * One colour per message family: urgency is carried by hue, time state
 * (active/upcoming/ended) by line style and opacity, so it stays legible in
 * every palette. Optional so a user theme without it still loads; `colors.ts`'s
 * `noticesColors` falls back to day's block.
 */
export interface NoticesColors {
  /**
   * NW, coastal + local navigational warnings: red/orange, "safety-relevant
   * now".
   */
  warning: string;
  /** Firing exercise / a firing area that is firing today: red, hatched. */
  firing: string;
  /**
   * NM Temporary (T): magenta, S-52's annotation colour (CHMGD's role) and the
   * classic T&P notice colour.
   */
  temporary: string;
  /** NM Preliminary (P): magenta like T, drawn dashed (not happened yet). */
  preliminary: string;
  /** NM Permanent, a chart correction: violet, "your chart differs here". */
  permanent: string;
  /** A permanent firing area that is not firing today: thin grey context. */
  inactive: string;
  /** Fill of the round class-icon badge (the glyph and ring take the family colour). */
  badge: string;
  /** shortId / vertex-label text. */
  label: string;
  /** Halo behind that text and around the icon badge. */
  halo: string;
}

/**
 * OSM/satellite raster dimming, for `chartStyle.ts` `rasterPaint`. Absent (not
 * `{}`) for a theme whose canvas is bright: day/whiteback/slick must have no
 * raster-paint keys at all.
 */
export interface RasterDim {
  brightness: number;
  saturation: number;
}

/**
 * OSM/satellite colour filter, for `chartStyle.ts` `basemapTintPaint`; never
 * for a plugin's data wash. `contrast` is MapLibre's `raster-contrast`, clamped
 * to `[-1, 1]`; see the test in chartStyle.test.ts.
 */
export interface BasemapTint {
  hueRotate: number;
  contrast: number;
}

/**
 * Per-layer paint for the vector OSM basemap (`chartStyle.ts`'s `world-*`
 * layers). Required (unlike `basemapTint`/`rasterDim`): a vector layer has no
 * "untouched" state to opt into.
 */
export interface BasemapColors {
  /** `world-roads`' `line-color` for motorway/trunk/primary ways (keyed on
   * Protomaps' `kind_detail`). */
  roadMajor: string;
  /** `world-roads`' `line-color` for every other road class. */
  roadMinor: string;
  /** `world-places`' `text-color`. */
  place: string;
  /**
   * `world-places`' `text-halo-color`: the contrast a place label needs against
   * whatever chart ink sits under it, same role as `overlay.halo`.
   */
  placeHalo: string;
  /**
   * `world-earth`'s `fill-color`: land, at world context zoom. The sea has no
   * fill: it would be indistinguishable from the unpainted background.
   */
  land: string;
  /**
   * `world-boundaries`' `line-color`: country/region administrative lines,
   * deliberately understated (dashed and hairline), so they never read as a
   * physical line such as a shore or a contour.
   */
  boundary: string;
  /**
   * `world-green`'s `fill-color`: parks, woods and forest from Protomaps'
   * `landuse` layer. Optional: absent hides the layer.
   */
  green?: string;
  /**
   * When set, `roadMajor`/`roadMinor` fill a zoom-widening line and
   * `world-roads-casing` draws this colour as its outline underneath (the
   * white-road-with-grey-edge look). Absent keeps the 0.75 px hairline and
   * hides the casing layer.
   */
  roadCasing?: string;
  /**
   * `world-water`'s `fill-color`: inland water only (lakes, rivers, basins,
   * canals; Protomaps' `water` polygons minus `ocean`). The sea stays unpainted
   * (see `land`), but `earth` covers lakes, so without this they read as land.
   * Optional: absent hides the layer.
   */
  water?: string;
  /**
   * `world-waterways`' `line-color`: rivers/streams/canals as lines. Falls back
   * to `water`; hidden when both are absent.
   */
  waterway?: string;
  /**
   * `world-coastline`'s `line-color`: a thin shore stroke along `earth`'s edge,
   * where no ENC covers. Optional.
   */
  coastline?: string;
  /**
   * `world-coast-band`'s `line-color`: a soft shallow-water band just seaward
   * of the shore. Optional.
   */
  coastBand?: string;
}

/**
 * AIS target and own-ship fill colours, for `core/layers/aisSymbols.ts`'s
 * `vesselColors`. Optional: absent keeps `AIS_COLORS`, the fixed
 * palette-independent risk colours. A night theme sets the same hues, dimmed:
 * risk must still read green/yellow/red/grey at a glance without being the
 * brightest thing on a dark-adapted screen.
 */
export interface VesselColors {
  green: string;
  yellow: string;
  red: string;
  unknown: string;
  own: string;
  /**
   * A buddy's hull: not a risk colour and not own ship's red. A night theme
   * dims it like the rest.
   */
  buddy: string;
}

/**
 * Depth-contour `line-width` in px, for `chartStyle.ts`'s `contourPaint`.
 * Absent means the reference's own 2 (safety) / 1 (other); paper/graphite thin
 * both.
 */
export interface ContourWidth {
  safety: number;
  other: number;
}

/**
 * Per-theme `text-font` stacks; `expr.ts`'s `TEXT_FONT` is every theme's
 * default. Always end a custom stack with `"Noto Sans Medium"`: a
 * display/script face is Latin-only and a character it lacks turns to tofu.
 */
export interface ThemeFonts {
  /**
   * Upright serif for land-side names: basemap place labels above the village
   * tier, LNDMRK's named-tower adjunct. Falls back to `TEXT_FONT`.
   */
  upright?: string[];
  /**
   * Italic variant of `upright`, for names on the water (SEAARE's bays/sounds,
   * the ATON OBJNAM label), following the cartographic convention of italic for
   * water and upright for land.
   */
  italic?: string[];
  /**
   * Forces every text layer the chart style builds (chart, basemap, and the
   * shorthand: litdsn, soundings, "Wk") onto this one stack, overriding both
   * roles above and `TEXT_FONT`, for a theme that wants one lettering
   * throughout. The imperatively-added overlays (own ship, AIS, measure, POI,
   * route) are not in `buildStyle` and keep `TEXT_FONT`. Absent changes
   * nothing.
   */
  all?: string[];
}

/**
 * A uniform `text-halo-*` glow, read only by `colors.ts`'s `haloPaint()`.
 * Absent means no glow: `paper*`/`graphite*` omit it for a flat-ink look.
 */
export interface TextHalo {
  color: string;
  width: number;
  /** `text-halo-blur`, px. Absent/0 keeps a crisp edge. */
  blur?: number;
}

export interface ThemeDef {
  id: Palette;
  /** Display name for the Settings theme dropdown (`settings/device.tsx`). */
  label: string;
  /**
   * The 25 S-52 colour tokens: either a slice of the generated `S52_TABLES`
   * (day/dusk/night/whiteback/blackback) or, for a theme with no upstream table
   * (`slick`), hand-authored in that theme's own file.
   */
  s52: S52Colors;
  /**
   * The empty canvas under everything before a tile paints. Not an S-52 colour;
   * must be distinct from this table's own NODTA/LANDA (colors.test.ts checks
   * both).
   */
  canvas: string;
  /**
   * Where this theme sits in the Settings dropdown. The backend serves
   * `/themes` as an array in this order already.
   */
  order: number;
  /**
   * Whether this palette's app colours are dark. Drives `color-scheme: dark`
   * and the MapLibre-control overrides in `GET /api/themes.css`; the frontend
   * reads it only in tests.
   */
  dark: boolean;
  /**
   * The 18 Tailwind `--color-*` tokens for the app around the chart. Not read
   * by any frontend code: applied as CSS instead (`/api/themes.css`, plus
   * index.css's `@theme static` for day).
   */
  chrome: Readonly<Record<string, string>>;
  /**
   * Role → hex for icon recolouring (`./iconRoles.ts`). chartcore serves one
   * palette-neutral SVG per symbol carrying `#fe00XX` sentinels; all 35 roles
   * always. Six are not authored in the JSON; see {@link AuthoredThemeDef}.
   */
  icons: IconRoleColors;
  routeOverlay: RouteOverlayColors;
  overlay: OverlayColors;
  poi: PoiColors;
  /**
   * See {@link NoticesColors}; optional so a user theme without it still loads.
   */
  notices?: NoticesColors;
  /** See {@link BasemapColors} for why this is required. */
  basemap: BasemapColors;
  rasterDim?: RasterDim;
  basemapTint?: BasemapTint;
  contourWidth?: ContourWidth;
  /**
   * Whether the sector-light overlay draws its OUTLW outline
   * (`features/sector-lights/overlay.ts`). Absent/true matches the reference;
   * `false` (paper) drops it.
   */
  sectorOutline?: boolean;
  /**
   * Scales the sector-light arc's colour ring relative to the reference
   * half-widths (S52CondRules.cpp in ochartsng, GPLv2). A theme with
   * `sectorOutline: false` widens this, since it has no OUTLW ring for
   * contrast.
   */
  sectorArcScale?: number;
  /** See {@link ThemeFonts}'s own docstring. */
  fonts?: ThemeFonts;
  /** See {@link TextHalo}'s own docstring. */
  textHalo?: TextHalo;
  /** See {@link VesselColors}'s own docstring. */
  vessels?: VesselColors;
  /**
   * When true, `world-places` renders three settlement ranks
   * (city/town/village) in distinct type styles, like a printed chart.
   * Absent/false keeps the uniform style.
   */
  placeLabelTiers?: boolean;
}

/**
 * A theme's `icons` block as authored: 29 of the 35 roles. The six
 * `DERIVED_ICON_ROLES` (./derivedIcons.ts) are absent so they can't drift from
 * the theme's own palette.
 */
export type AuthoredIconRoleColors = Omit<IconRoleColors, DerivedIconRole>;

/**
 * A theme as it is on disk / on the wire. Identical to {@link ThemeDef} but for
 * the six unauthored icon roles; `./derivedIcons.ts`'s `resolveTheme` turns one
 * into the other, and `./source.ts` is the only caller.
 */
export interface AuthoredThemeDef extends Omit<ThemeDef, "icons"> {
  icons: AuthoredIconRoleColors;
}
