// S-52 colour tokens (DAY_BRIGHT/DUSK/NIGHT) plus the one colour that's ours
// (CANVAS), and every other colour the map code needs. All maps here are
// refilled in place when a live theme set lands (`themes/source.ts`): never
// re-point them or copy them at module load. Night is a contrast inversion, not
// a dimmed day: don't derive it from day.

import { parseColor, type Color } from "@kobalte/core/colors";
import type { S52Colors } from "./s52Tables.generated";
import { THEME_BY_ID, THEMES } from "./themes";
import type {
  BasemapColors,
  IconRoleColors,
  NoticesColors,
  OverlayColors,
  PoiColors,
  RouteOverlayColors,
  TextHalo,
  ThemeFonts,
} from "./themes";
import { onThemesChanged, trackThemes } from "./themes/source";
import { overrideField } from "./themes/override";

/**
 * Which colour table the chart and the app draw from. A hand-written union:
 * deriving it (`THEMES[number]["id"]`) would collapse to `string` and lose
 * typo-checking.
 */
export type Palette = "modern-paper-2" | "modern-paper-2-night-dim" | "modern-paper-2-night-red";

/** The Day theme: what a new screen starts with, and the fallback for an
 * unknown palette. */
export const DAY: Palette = "modern-paper-2";

/** Dark themes that no longer exist, for screens and profiles that still name
 * one: bright Day would blind somebody at night. */
const RETIRED_DARK: ReadonlyMap<unknown, Palette> = new Map<unknown, Palette>([
  ["night", "modern-paper-2-night-red"],
  ["dusk", "modern-paper-2-night-dim"],
  ["graphite", "modern-paper-2-night-dim"],
  ["graphite2", "modern-paper-2-night-dim"],
  ["blackback", "modern-paper-2-night-dim"],
  ["modern-paper-2-moonlight", "modern-paper-2-night-dim"],
]);

/** A stored palette, checked against the themes there are. */
export const coercePalette = (raw: unknown): Palette =>
  (PALETTES as readonly unknown[]).includes(raw) ? (raw as Palette) : (RETIRED_DARK.get(raw) ?? DAY);

/**
 * Every palette, in the backend's `/themes` order: day, dusk, night, then any
 * the user added. Rebuilt in place.
 */
export const PALETTES: readonly Palette[] = [];

/** One palette's colour table: the S-52 tokens, plus our CANVAS. */
export type S52Table = S52Colors & {
  /**
   * The empty canvas under everything, before any tile has painted. Not an S-52
   * colour; each theme JSON has its own `canvas` field.
   */
  CANVAS: string;
};

/**
 * The colour tables, one per palette: each theme's `s52` plus its own `canvas`.
 */
export const S52_PALETTES: Record<Palette, S52Table> = {} as Record<Palette, S52Table>;

/**
 * The colour table for a palette, with the theme editor's session-only
 * overrides merged in (`themes/override.ts`): CANVAS plus any touched S-52
 * tokens.
 */
export function paletteColors(palette: Palette): S52Table {
  trackThemes();
  const base = S52_PALETTES[palette] ?? S52_PALETTES[DAY];
  const canvas = overrideField(palette, "canvas");
  const s52 = overrideField(palette, "s52");
  if (canvas === undefined && s52 === undefined) return base;
  return {
    ...base,
    // Unparseable entries are dropped: the editor's free-text fields are
    // invalid mid-keystroke, and `s52ColourToHex` throws on those.
    ...(s52 ? Object.fromEntries(Object.entries(s52).filter(([, v]) => isColourValue(v))) : {}),
    ...(canvas !== undefined ? { CANVAS: canvas } : {}),
  };
}

/**
 * Does this text parse as a colour `s52ColourToHex` can read? `#rrggbbaa`
 * covers alpha-bearing theme values; `rgb()`/`rgba()` are accepted for
 * free-text editor fields and hand-written themes.
 */
export function isColourValue(v: string): boolean {
  const s = v.trim();
  return (
    /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(s) ||
    /^rgba?\(\d+,\s*\d+,\s*\d+(,\s*[\d.]+)?\)$/.test(s)
  );
}

/**
 * A theme colour value as a Kobalte `Color` for the picker; `undefined`, never
 * a throw, for text that's not (yet) a colour. Gated by `isColourValue`, since
 * Kobalte accepts notations a theme mustn't use.
 */
export function parseThemeColour(value: string): Color | undefined {
  if (!isColourValue(value)) return undefined;
  try {
    return parseColor(value.trim());
  } catch {
    return undefined;
  }
}

/**
 * The inverse: a picker's `Color` back as `#rrggbb`/`#rrggbbaa`, lowercase, as
 * in theme JSON. The 8-bit alpha byte decides, not the float (`alpha === 1`
 * misses 0.999->`ff`); pinned in `themeColourParsers.test.ts`.
 */
export function formatThemeColour(color: Color): string {
  const hexa = color.toString("hexa").toLowerCase();
  return hexa.endsWith("ff") ? hexa.slice(0, 7) : hexa;
}

/**
 * Any theme colour as a bare lowercase `rrggbb` triple, the address form
 * chartcore's `icons::resolve` wants (`TSS-arrow,c545c3`; `resolve_literal` in
 * mod.rs). Alpha is dropped.
 */
export function s52ColourToHex(rgb: string): string {
  const hex = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(rgb.trim());
  if (hex) {
    const h = hex[1].toLowerCase();
    // Short forms expand a nibble per channel; the alpha nibble/byte is then
    // sliced off, so #rgba and #rrggbbaa reduce to their opaque triple.
    const full = h.length <= 4 ? h.replace(/./g, (c) => c + c) : h;
    return full.slice(0, 6);
  }
  const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*[\d.]+)?\)$/.exec(rgb.trim());
  if (!m) throw new Error(`s52ColourToHex: not a "#rrggbb"/"#rrggbbaa" or "rgb(r, g, b)" value: ${rgb}`);
  const [, r, g, b] = m;
  const byte = (n: string) => Number(n).toString(16).padStart(2, "0");
  return `${byte(r)}${byte(g)}${byte(b)}`;
}

/**
 * Same value as three 0-255 channels, `undefined` if not a colour, for callers
 * that paint every frame.
 */
export function s52ColourToRgb(value: string): [number, number, number] | undefined {
  let hex: string;
  try {
    hex = s52ColourToHex(value);
  } catch {
    return undefined;
  }
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}

// Overlay/marker/canvas colours for surfaces that cannot read a CSS variable
// (WebGL paint, Canvas-2D, SVG). Colour literals live here and nowhere else,
// enforced by style/theming.gate.test.ts.

/**
 * S-52's magenta for pointing something out: marker ring, highlight wash, go-to
 * pin. The theme's own CHMGD, not a literal.
 */
export function markerMagenta(palette: Palette): string {
  return paletteColors(palette).CHMGD;
}

/**
 * White halo behind the magenta marker/highlight glow: the day value. On-chart
 * crosshair/marker halos adapt via `OVERLAY_COLORS[palette].markerHalo`
 * instead. Used directly for the delete × cross, which sits on an opaque badge.
 */
export const MARKER_HALO = "#ffffff";

/**
 * Debug cell-coverage overlay: bright cyan, distinct from the chart's own
 * magenta and maplibre's red tile grid.
 */
export const DEBUG_CELL = "#00d5ff";
export const DEBUG_CELL_HALO = "#000000";

/**
 * "This stretch is not verified": any leg of a plan `chartcore.shortest_path`
 * couldn't verify (`PlanResponse.approximate_legs`: start/end inside charted
 * danger, unreachable, or flagged by the per-leg re-check) draws dashed in this
 * colour. Fixed, not per palette, so a warning reads the same day and night.
 */
export const ROUTE_WARNING = "#ff8a00";
export const ROUTE_WARNING_HALO = "#000000";
/**
 * The anchor watch while it alarms (features/anchor/overlay.ts): the
 * `--color-alarm` value, which WebGL paint cannot read as a var. Fixed, not per
 * palette, like `ROUTE_WARNING`.
 */
export const ANCHOR_ALARM = "#dc2626";

/**
 * Fade colour for a plugin's animated canvas trails, painted at low alpha under
 * `destination-in`: only alpha matters.
 */
export const CANVAS_FADE_MASK = "#000";

/**
 * Dark readout-badge backdrop + light text, always dark so a value stays
 * legible over any palette (--color-on-scrim in CSS).
 */
export const SCRIM_BG = "rgba(0,0,0,0.75)";
export const SCRIM_FG = "#ffffff";

export type { BasemapColors, NoticesColors, OverlayColors, PoiColors, RouteOverlayColors, ThemeFonts } from "./themes";

/**
 * The route overlay's colours per palette. A WebGL paint property can't resolve
 * a CSS var, so these mirror the --color-route/--color-accent that index.css
 * sets; `themes/index.test.ts` asserts every theme's block agrees.
 */
export const ROUTE_OVERLAY_COLORS: Record<Palette, RouteOverlayColors> = {} as Record<Palette, RouteOverlayColors>;

/** The route overlay colours for a palette, merging the theme editor's
 * session-only override the way `overlayColors`/`poiColors` do. */
export function routeOverlayColors(palette: Palette): RouteOverlayColors {
  trackThemes();
  const base = ROUTE_OVERLAY_COLORS[palette] ?? ROUTE_OVERLAY_COLORS[DAY];
  return overrideField(palette, "routeOverlay") ?? base;
}

/**
 * The crosshair / measure overlay colours per palette. `halo` is the measure
 * line's halo; `markerHalo` is the crosshair rings' opaque one.
 */
export const OVERLAY_COLORS: Record<Palette, OverlayColors> = {} as Record<Palette, OverlayColors>;

/**
 * The overlay colours for a palette, falling back to day for an unknown value
 * (see `paletteColors`).
 */
export function overlayColors(palette: Palette): OverlayColors {
  trackThemes();
  const base = OVERLAY_COLORS[palette] ?? OVERLAY_COLORS[DAY];
  return overrideField(palette, "overlay") ?? base;
}

/**
 * The OSM POI overlay colours per palette (features/poi/overlay.ts): marker
 * fill by `kind`, fallback `other`, name `label`. Nothing paints `label` (names
 * are in the basemap); it remains a theme field.
 */
export const POI_COLORS: Record<Palette, PoiColors> = {} as Record<Palette, PoiColors>;

/** The POI colours for a palette, day-fallback like `overlayColors`. */
export function poiColors(palette: Palette): PoiColors {
  trackThemes();
  const base = POI_COLORS[palette] ?? POI_COLORS[DAY];
  return overrideField(palette, "poi") ?? base;
}

/**
 * The Notices to Mariners overlay colours per palette (`features/notices`).
 * Only themes that declare a `notices` block appear here; the field is optional
 * so a user theme without it still loads.
 */
export const NOTICES_COLORS: Partial<Record<Palette, NoticesColors>> = {};

/**
 * Last-resort notices colours, used only if even day lacks the block. Keeps the
 * overlay from painting `undefined`.
 */
const NOTICES_FALLBACK: NoticesColors = {
  warning: "#e0561b",
  firing: "#d4202a",
  temporary: "#c026d3",
  preliminary: "#c026d3",
  permanent: "#6d4fc2",
  inactive: "#7d898c",
  badge: "#ffffff",
  label: "#1f2937",
  halo: "#ffffff",
};

/**
 * The notices colours for a palette: the theme's own block, else day's, else
 * the fallback above; the theme editor's session override spreads over it (a
 * user theme without the block seeds the editor with a partial object).
 */
export function noticesColors(palette: Palette): NoticesColors {
  trackThemes();
  const base = NOTICES_COLORS[palette] ?? NOTICES_COLORS[DAY] ?? NOTICES_FALLBACK;
  const patch = overrideField(palette, "notices");
  return patch ? { ...base, ...patch } : base;
}

/**
 * The vector OSM basemap's per-layer colours (`chartStyle.ts`'s `world-*`
 * layers).
 */
export const BASEMAP_COLORS: Record<Palette, BasemapColors> = {} as Record<Palette, BasemapColors>;

/** The basemap colours for a palette, day-fallback like `poiColors`. */
export function basemapColors(palette: Palette): BasemapColors {
  trackThemes();
  const base = BASEMAP_COLORS[palette] ?? BASEMAP_COLORS[DAY];
  return overrideField(palette, "basemap") ?? base;
}

/**
 * Per-theme `text-font` stacks. `Partial` since most themes have none; read
 * through `themeFonts` below.
 */
export const THEME_FONTS: Partial<Record<Palette, ThemeFonts>> = {};

/**
 * A palette's font stacks, `{}` (not day's) when it has none, so `upright ??
 * TEXT_FONT` is the correct fallback everywhere.
 */
export function themeFonts(palette: Palette): ThemeFonts {
  trackThemes();
  return THEME_FONTS[palette] ?? {};
}

/**
 * Per-theme text glow. The ink-on-paper themes
 * (the ink-on-paper ones) deliberately have none.
 */
export const THEME_TEXT_HALO: Partial<Record<Palette, TextHalo>> = {};

/**
 * The `text-halo-*` paint fragment for a palette. `{}` (no keys, not zero
 * width) when the theme has none. Chart shorthand (soundings, "Wk", NATSUR)
 * never uses this in any theme; pinned by `chartShorthand.test.ts`.
 */
export function haloPaint(
  palette: Palette,
  color?: string,
): Partial<{ "text-halo-color": string; "text-halo-width": number; "text-halo-blur": number }> {
  trackThemes();
  const halo = THEME_TEXT_HALO[palette];
  if (!halo) return {};
  return {
    "text-halo-color": color ?? halo.color,
    "text-halo-width": halo.width,
    "text-halo-blur": halo.blur ?? 0,
  };
}

/**
 * Role -> hex for icon recolouring (`atonIcons.ts` substitutes it into every
 * symbol SVG before rasterising).
 */
export function iconRoleColors(palette: Palette): IconRoleColors {
  trackThemes();
  const base = ICON_COLORS[palette] ?? ICON_COLORS[DAY];
  const patch = overrideField(palette, "icons");
  return patch ? { ...base, ...patch } : base;
}

/** Each theme's `icons` block, keyed by palette. */
export const ICON_COLORS: Record<Palette, IconRoleColors> = {} as Record<Palette, IconRoleColors>;

/**
 * Display names for the Settings theme dropdown. Here so it's rebuilt in place
 * too: a snapshot taken before `/api/themes` landed would keep the fallback
 * labels.
 */
export const PALETTE_LABELS: Readonly<Record<Palette, string>> = {} as Record<Palette, string>;

/**
 * Refill every map above from the current theme set, in place; see this file's
 * header.
 */
function rebuildPaletteMaps(): void {
  const refill = <T>(map: Record<string, T>, value: (t: (typeof THEMES)[number]) => T | undefined): void => {
    for (const key of Object.keys(map)) delete map[key];
    for (const t of THEMES) {
      const v = value(t);
      if (v !== undefined) map[t.id] = v;
    }
  };
  const palettes = PALETTES as Palette[];
  palettes.length = 0;
  palettes.push(...(THEMES.map((t) => t.id) as Palette[]));
  refill(S52_PALETTES, (t) => ({ ...t.s52, CANVAS: t.canvas }));
  refill(ROUTE_OVERLAY_COLORS, (t) => t.routeOverlay);
  refill(OVERLAY_COLORS, (t) => t.overlay);
  refill(POI_COLORS, (t) => t.poi);
  refill(NOTICES_COLORS as Record<string, NoticesColors>, (t) => t.notices);
  refill(BASEMAP_COLORS, (t) => t.basemap);
  refill(ICON_COLORS, (t) => t.icons);
  refill(PALETTE_LABELS as Record<string, string>, (t) => t.label);
  refill(THEME_FONTS as Record<string, ThemeFonts>, (t) => t.fonts);
  refill(THEME_TEXT_HALO as Record<string, TextHalo>, (t) => t.textHalo);
}

rebuildPaletteMaps();
onThemesChanged(rebuildPaletteMaps);

export { THEME_BY_ID, THEMES };

// The route-test overlay (features/routing/routeTest): fixed diagnostic
// colours, not per palette.

/**
 * The stroke/glyph on a solid `ROUTE_WARNING` badge (routeTest's "check
 * manually" marker). Bare white, since it sits on its own opaque colour.
 */
export const ROUTE_WARNING_CONTRAST = "#ffffff";

/**
 * Debug routing overlay ("Test a route"): the hazard geometry and search box a
 * plan used. Three distinct hues, so all can be on screen together: hazard
 * geometry in a saturated red (not `ROUTE_WARNING`'s orange), the search box in
 * `DEBUG_CELL`'s cyan, and coarse-corridor waypoints in violet.
 */
export const DEBUG_HAZARD_FILL = "#ff3355";
export const DEBUG_HAZARD_LINE = "#ff3355";
export const DEBUG_BBOX_LINE = DEBUG_CELL;
export const DEBUG_COARSE_WAYPOINT = "#a855f7";
export const DEBUG_COARSE_WAYPOINT_HALO = "#000000";

/**
 * The route-test overlay's `"mivnav"` fine-search-failure layer
 * (`find_artifact_route_debug`, backend).
 * `CONSTRAINT_CLASS_COLORS`: one hue per constraint class the rejected leg was
 * built against: the hard block red, the charted-depth family greens,
 * `coverage` blue, the soft tiers amber/orange, the rest spread across the
 * wheel. Any class not listed falls back to `CONSTRAINT_CLASS_FALLBACK` grey.
 * `FIELD_CELL_RGBA`: the search grid raster, `[r, g, b, a]` per
 * `DebugField.codes` value. Open water is fully transparent, so the grid shows
 * what was in the way; `unknown-blocked` (outside `M_COVR` with no charted
 * depth, the usual reason a leg is rejected) is the most opaque.
 * `FIELD_START_RGB` / `FIELD_GOAL_RGB` mark the snapped endpoints opaque.
 */
export const CONSTRAINT_CLASS_COLORS: Record<string, string> = {
  hard: "#e02424",
  charted_depth: "#16a34a",
  coverage: "#2563eb",
  depth_avoid: "#f97316",
  depth_soft: "#facc15",
  unsurveyed: "#a855f7",
  caution: "#eab308",
  cable: "#db2777",
  tss: "#0891b2",
  preferred: "#22c55e",
  survey: "#8b5cf6",
  atba: "#dc2626",
  check_manually: "#f59e0b",
};
export const CONSTRAINT_CLASS_FALLBACK = "#9ca3af";
export const FIELD_CELL_RGBA: Record<number, [number, number, number, number]> = {
  0: [0, 0, 0, 0],
  1: [224, 36, 36, 150],
  2: [249, 115, 22, 165],
  3: [13, 148, 136, 120],
  4: [250, 204, 21, 90],
};
export const FIELD_START_RGB: [number, number, number] = [56, 189, 248];
export const FIELD_GOAL_RGB: [number, number, number] = [217, 70, 239];
// Same two colours as hex, for the raw query-point markers (`overlay.ts`'s
// `legEndpoint` features). Plotted whether or not the search snapped that end:
// a `goal_blocked` leg has no `goalCell` to mark in the raster.
export const FIELD_START_HEX = "#38bdf8";
export const FIELD_GOAL_HEX = "#d946ef";
export const FIELD_ENDPOINT_STROKE = "#ffffff";

/** Eight steps, calm to extreme: strong and dark by day, light by night. */
export type WeatherColors = readonly (readonly [day: string, night: string])[];

/** What the weather view colours the chart by (features/weather/fields.ts has
 * the value of each step). Wind and gusts share theirs, by the Beaufort scale. */
export const WEATHER_COLORS = {
  wind: [
    ["#6b7f99", "#5f6f80"],
    ["#1f7fb8", "#5aa7d6"],
    ["#0f8a5f", "#58c794"],
    ["#b88700", "#e3c04a"],
    ["#e0620d", "#f0924a"],
    ["#cc1f2f", "#f0606a"],
    ["#8f1fa8", "#d078e6"],
    ["#4a1070", "#f0c8ff"],
  ],
  waves: [
    ["#6b7f99", "#5f6f80"],
    ["#1f7fb8", "#5aa7d6"],
    ["#0f8a5f", "#58c794"],
    ["#b88700", "#e3c04a"],
    ["#e0620d", "#f0924a"],
    ["#cc1f2f", "#f0606a"],
    ["#8f1fa8", "#d078e6"],
    ["#4a1070", "#f0c8ff"],
  ],
  rain: [
    ["#7d8794", "#66707c"],
    ["#5b93b8", "#6f9fc0"],
    ["#2f82c4", "#5ab0ea"],
    ["#1a5fc0", "#6d9cff"],
    ["#3b3fb5", "#9a94ff"],
    ["#7a2bb0", "#c98aff"],
    ["#b01f8a", "#ff86d6"],
    ["#7a0f3c", "#ffc0d8"],
  ],
  visibility: [
    ["#6a1090", "#f0a0ff"],
    ["#b01f6a", "#ff86b8"],
    ["#cc1f2f", "#f0606a"],
    ["#e0620d", "#f0924a"],
    ["#b88700", "#e3c04a"],
    ["#0f8a5f", "#58c794"],
    ["#4f7f9a", "#6f8fa5"],
    ["#6b7f99", "#5f6f80"],
  ],
  temperature: [
    ["#5a1f9a", "#c9a0ff"],
    ["#1a5fc0", "#6d9cff"],
    ["#1f8fb8", "#5ac0e0"],
    ["#0f8a5f", "#58c794"],
    ["#6f8f00", "#b8d050"],
    ["#b88700", "#e3c04a"],
    ["#e0620d", "#f0924a"],
    ["#cc1f2f", "#f0606a"],
  ],
  pressure: [
    ["#8f1fa8", "#d078e6"],
    ["#cc1f2f", "#f0606a"],
    ["#e0620d", "#f0924a"],
    ["#b88700", "#e3c04a"],
    ["#0f8a5f", "#58c794"],
    ["#1f8fb8", "#5ac0e0"],
    ["#1a5fc0", "#6d9cff"],
    ["#5a1f9a", "#c9a0ff"],
  ],
} satisfies Record<string, WeatherColors>;

/** The weather view's lines and their figures: isobars and isotherms. */
export const weatherLineColors = (dark: boolean): { ink: string; halo: string } =>
  dark ? { ink: "#c9a58f", halo: "#000000" } : { ink: "#3b3f5c", halo: "#ffffff" };
