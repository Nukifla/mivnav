// How the plan looks, once: the map layers (overlay.ts) and the canvas of a
// drag (live.ts) both draw from this, or letting go would show.

import { DAY, routeOverlayColors, THEME_BY_ID, type Palette } from "../../../../core/style/colors";
import type { PlanLeg } from "../types";

export const LOOK = {
  line: 3.4,
  halo: 7,
  /** Added to both for a selected leg or one under the mouse. */
  wider: 1.5,
  way: { line: 3, halo: 5, opacity: 0.36, hotOpacity: 0.8, hotWider: 1.5 },
  /** Not checked against the chart yet. */
  pale: 0.4,
  /** Under engine: nearly closed, unlike what is not checked. */
  engine: [0.1, 1.7],
  /** Dash and gap in line widths, as MapLibre counts them; round ends. */
  dash: [3.2, 2.4],
  dots: [0.6, 2.4],
  stop: 6,
  stopStroke: 3,
  stopHalo: 3.5,
  last: 7.5,
  lastDot: 2.4,
  quiet: 4,
  quietStroke: 2.4,
  glow: 15,
  glowOpacity: 0.2,
  preview: { line: 3, halo: 6, opacity: 0.7, dot: 6 },
  band: { line: 2, dash: [3, 3] },
} as const;

export interface Colors {
  route: string;
  halo: string;
  /** Too shallow, not checked, after dark. */
  amber: string;
  text: string;
}

export function colorsOf(palette: Palette): Colors {
  const c = routeOverlayColors(palette);
  const chrome = (THEME_BY_ID[palette] ?? THEME_BY_ID[DAY])!.chrome;
  return { route: c.route, halo: c.halo, amber: chrome.notice!, text: chrome.fg! };
}

/** `engine`: under engine on a way by the wind. `dash`: straight by choice. `check`: perhaps too shallow. `guess`: nobody
 * checked it. `none`: no way. */
export type Stroke = "line" | "engine" | "dash" | "check" | "guess" | "none";

/** The stroke of one piece of a leg; `approximate` and `check` from its lists. */
export function strokeOf(leg: Pick<PlanLeg, "mode" | "state" | "points">, approximate: boolean, check = false): Stroke {
  if (leg.state === "none") return "none";
  if (leg.state === "offline") return "guess";
  if (leg.mode === "straight") return "dash";
  // Rough so far: pale, but the line it will be; straight across until then.
  if (leg.state === "planning") return leg.points.length > 2 ? (check ? "check" : "line") : "dash";
  return approximate ? "guess" : check ? "check" : "line";
}

export const isPale = (leg: Pick<PlanLeg, "state">): boolean => leg.state === "planning";
export const isAmber = (s: Stroke): boolean => s === "check" || s === "guess" || s === "none";
export const isSolid = (s: Stroke): boolean => s === "line" || s === "check";
