// The route-test probe's own diagnostic colours, moved out of the host's
// core/style/colors.ts with the probe. Bare, not per-palette — a diagnostic
// layer needs a fixed, unambiguous read on day or night alike.

import { DEBUG_CELL } from "../../../../frontend/src/core/style/colors";

/** The stroke/glyph that reads against a solid `ROUTE_WARNING` badge fill
 *  (routeTest's "check manually" marker) — bare white, same "fixed, not
 *  per-palette" reasoning as `ROUTE_WARNING` itself: a badge sitting on
 *  its own opaque colour spends no dark-adaptation budget the way
 *  `MARKER_HALO`'s themed variants (drawn directly over the chart) must. */
export const ROUTE_WARNING_CONTRAST = "#ffffff";

/** DEBUG routing overlay ("Test a route", this probe,
 *  #owqqcdqe 2026-08-10): the exact hazard geometry and search box a
 *  plan actually used, so "why did it put a point there" is a visual
 *  question, not a guess. Bare, not per-palette, same reasoning as
 *  `DEBUG_CELL`/`ROUTE_WARNING` above — a diagnostic layer needs a fixed,
 *  unambiguous read on day or night alike, not a themed one. Three
 *  distinct hues, none reused from an existing layer, so all three can be
 *  on screen together without one reading as another: hazard geometry
 *  (a saturated red, distinct from `ROUTE_WARNING`'s orange and every
 *  alarm-red chrome token — this is charted danger, not a route problem),
 *  the search box (`DEBUG_CELL`'s own cyan family, reused outright: same
 *  role, "here is the box a search actually looked in", as the cell-
 *  coverage overlay's own boundary), and a coarse-corridor waypoint (violet — the
 *  one thing here that ISN'T hazard or box, so it earns its own hue). */
export const DEBUG_HAZARD_FILL = "#ff3355";
export const DEBUG_HAZARD_LINE = "#ff3355";
export const DEBUG_BBOX_LINE = DEBUG_CELL;
export const DEBUG_COARSE_WAYPOINT = "#a855f7";
export const DEBUG_COARSE_WAYPOINT_HALO = "#000000";

/** The route-test overlay's `"mivnav"` fine-search-failure layer
 *  (`find_artifact_route_debug`, backend). Two parts, both diagnostic, so
 *  both are fixed hues — never themed, same reasoning as the `DEBUG_*`
 *  tokens above.
 *
 *  `CONSTRAINT_CLASS_COLORS` — one hue per constraint class the rejected
 *  leg was built against, chosen only to be told apart at a glance: the
 *  hard block red, the charted-depth family greens, `coverage` blue, the
 *  soft tiers amber/orange, the rest spread across the wheel. Any class
 *  not listed falls back to `CONSTRAINT_CLASS_FALLBACK` grey.
 *
 *  `FIELD_CELL_RGBA` — the search grid raster, `[r, g, b, a]` per
 *  `DebugField.codes` value. Open water is fully transparent so the grid
 *  reads as "what was in the way", not a wash; `unknown-blocked` (the
 *  usual reason a leg is rejected — outside `M_COVR` with no charted
 *  depth) is the most opaque. `FIELD_START_RGB` / `FIELD_GOAL_RGB` mark
 *  the snapped endpoints opaque. */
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
// Same two colours as hex, for the RAW query-point markers drawn on the
// GeoJSON debug source (`overlay.ts`'s `legEndpoint` features) — plotted
// regardless of whether the search actually snapped that end (a
// `goal_blocked` leg has no `goalCell` to mark inside the raster at all,
// so this is the only on-map indicator of where that leg's goal really
// was).
export const FIELD_START_HEX = "#38bdf8";
export const FIELD_GOAL_HEX = "#d946ef";
export const FIELD_ENDPOINT_STROKE = "#ffffff";
