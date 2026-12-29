// The auto-router's server settings: `config.routing` in the server's
// config.json (the backend's features/routing/config.py `RoutingConfig`).
// Core's ServerConfig keeps the section opaque, so this module owns its type,
// its coercion (any field may be absent) and the patch shape.

import { createSignal } from "solid-js";
import type { ConfigPatch, ServerConfig } from "../../core/serverConfig";

/** Vessel dimensions, safety margins and soft preferences for
 * `POST /routing/plan` — the backend's config.py `RoutingConfig`,
 * which documents each field. Every soft weight is OFF at `0`. */
export interface AutoroutingConfig {
  /** Which router plans: `"mivnav"` the standard one, `"mesh"` the search
   * on a precomputed triangle mesh. The standard one also answers whatever
   * the mesh router cannot. */
  engine: "mivnav" | "mesh";
  /** Metres. Fallback draft when a plan request omits `draft_m` and
   * SignalK reports none. */
  default_draft_m: number;
  /** Metres. The shallowest charted depth a route may use (never less than
   * the draft). `0`: draft plus `under_keel_margin_m`. */
  safety_depth_m: number;
  /** Metres added to draft to get the shallowest depth the router uses. */
  under_keel_margin_m: number;
  /** Metres, HARD clearance kept from every charted hazard. */
  lateral_margin_m: number;
  /** Metres, mast height — a bridge/overhead cable the boat cannot clear
   * is a HARD block. `0` (default) = no clearance check. */
  air_draft_m: number;
  /** Metres beyond a hazard's edge the shallow-water pull reaches. */
  shallow_avoidance_radius_m: number;
  /** How strongly to prefer water further from a hazard. */
  shallow_avoidance_weight: number;
  /** Soft cost inside TSS-family zones — keep out, cross straight. */
  tss_avoidance_weight: number;
  /** Discount on the "preferred route" family (fairway, recommended
   * track, navigation line, deep-water route). Below 1. */
  fairway_preference_weight: number;
  /** Soft cost over submarine cables/pipelines. */
  cable_avoidance_weight: number;
  /** Soft cost inside anchorage/caution/passage-restricted areas. */
  caution_area_avoidance_weight: number;
  /** Soft cost inside a low-confidence survey (CATZOC C/D/U). */
  low_confidence_survey_avoidance_weight: number;
  /** Penalty per heading change, scaled by how sharp it is. */
  turn_cost_weight: number;
  /** Charted-depth tiers above the hard floor (draft + under-keel
   * margin): up to `avoid_depth_below_m` costs `avoid_depth_weight`
   * (heavy), up to `soft_prefer_depth_below_m` costs
   * `soft_prefer_depth_weight` (light). */
  avoid_depth_below_m: number;
  avoid_depth_weight: number;
  soft_prefer_depth_below_m: number;
  soft_prefer_depth_weight: number;
  /** IALA region a lateral mark's colour is read against when neither the
   * mark nor the chart says. */
  iala_region: "A" | "B";
  /** Metres, how far from a mark the wrong-side cost reaches. */
  buoyage_avoidance_radius_m: number;
  /** Soft cost for passing a lateral/cardinal mark on the wrong side. */
  buoyage_avoidance_weight: number;
  /** Metres. The first and last leg may cross unsurveyed/uncharted water
   * within this radius of the requested endpoints (flagged check
   * manually); a blocked endpoint snaps to navigable water within it. */
  artifact_endpoint_grace_radius_m: number;
  /** How hazards are derated by survey confidence (CATZOC): `"full"`
   * buffer + depth allowance, `"half"`, `"depth_only"`, `"off"`. Part of
   * the `.mivnav` file name. Default `"off"`. */
  artifact_catzoc_allowance_mode: "full" | "half" | "depth_only" | "off";
  /** Releases entry-restricted areas (`RESTRN=8`), marine farms and
   * fishing facilities from hard block to soft cost. Entry-prohibited
   * stays blocked. */
  artifact_allow_restricted_entry: boolean;
  /** Build missing or stale routing graphs in the background. */
  artifact_auto_build: boolean;
  /** Metres, the vessel's beam: a narrower crossing on the topology route
   * is re-routed against the chart's exact hazard outlines. `0` = off. */
  mivnav_beam_m: number;
  /** TSS direction and buoyage side in the topology layer. */
  mivnav_directional_rules: boolean;
  /** By the wind: knots under engine, and the speed made good under sail
   * below which it runs. */
  sail_engine_kn: number;
  sail_engine_below_kn: number;
  /** Seconds lost by a tack or gybe. */
  sail_tack_s: number;
  /** What an hour under engine is worth in hours under sail; 1: the same. */
  sail_engine_hour: number;
  /** Minutes of sailing one start of the engine is worth. */
  sail_engine_start_min: number;
  /** Knots of wind to stay out of: on any course, and beating. 0: no limit. */
  sail_most_wind_kn: number;
  sail_most_wind_beating_kn: number;
  /** The same for gusts, and waves in metres. */
  sail_most_gust_kn: number;
  sail_most_wave_m: number;
  /** How far round a way may go for calmer water. */
  sail_comfort: "fast" | "balanced" | "comfortable";
  /** Per cent of the polar's speeds. */
  sail_speed_pct: number;
}

export const ENGINES = ["mivnav", "mesh"] as const;
export const COMFORT = ["fast", "balanced", "comfortable"] as const;
export const CATZOC_MODES = ["full", "half", "depth_only", "off"] as const;

/** The backend model's own defaults (config.py), for a field never written. */
export const AUTOROUTING_DEFAULTS: AutoroutingConfig = {
  engine: "mivnav",
  default_draft_m: 2.0,
  safety_depth_m: 0,
  under_keel_margin_m: 0,
  lateral_margin_m: 0,
  air_draft_m: 0,
  shallow_avoidance_radius_m: 300,
  shallow_avoidance_weight: 2,
  tss_avoidance_weight: 4,
  fairway_preference_weight: 0,
  cable_avoidance_weight: 0,
  caution_area_avoidance_weight: 2,
  low_confidence_survey_avoidance_weight: 1,
  turn_cost_weight: 2,
  avoid_depth_below_m: 4,
  avoid_depth_weight: 3,
  soft_prefer_depth_below_m: 6,
  soft_prefer_depth_weight: 0.8,
  iala_region: "A",
  buoyage_avoidance_radius_m: 40,
  buoyage_avoidance_weight: 2,
  artifact_endpoint_grace_radius_m: 150,
  artifact_catzoc_allowance_mode: "off",
  artifact_allow_restricted_entry: false,
  artifact_auto_build: true,
  mivnav_beam_m: 0,
  mivnav_directional_rules: true,
  sail_engine_kn: 6,
  sail_engine_below_kn: 3,
  sail_tack_s: 60,
  sail_engine_hour: 1.5,
  sail_engine_start_min: 30,
  sail_most_wind_kn: 30,
  sail_most_wind_beating_kn: 25,
  sail_most_gust_kn: 40,
  sail_most_wave_m: 2.5,
  sail_comfort: "balanced",
  sail_speed_pct: 100,
};

const ENUMS: Partial<Record<keyof AutoroutingConfig, readonly string[]>> = {
  engine: ENGINES,
  artifact_catzoc_allowance_mode: CATZOC_MODES,
  iala_region: ["A", "B"],
  sail_comfort: COMFORT,
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** An untrusted stored slice → a whole, valid config: every field present,
 * of its type (an enum one of its values), else the default. */
export function coerceAutoroutingConfig(raw: unknown): AutoroutingConfig {
  const src = isRecord(raw) ? raw : {};
  const out: Record<string, unknown> = { ...AUTOROUTING_DEFAULTS };
  for (const [key, fallback] of Object.entries(AUTOROUTING_DEFAULTS)) {
    const v = src[key];
    const allowed = ENUMS[key as keyof AutoroutingConfig];
    if (allowed) out[key] = typeof v === "string" && allowed.includes(v) ? v : fallback;
    else if (typeof fallback === "number") out[key] = typeof v === "number" && Number.isFinite(v) ? v : fallback;
    else if (typeof fallback === "boolean") out[key] = typeof v === "boolean" ? v : fallback;
  }
  return out as unknown as AutoroutingConfig;
}

/** Counts up when a setting of the router was saved on this screen. */
export const [settingsSaved, noteSettingsSaved] = createSignal(0);

/** The routing section of a server config document (absent: the defaults). */
export const autoroutingConfig = (config: ServerConfig | null | undefined): AutoroutingConfig =>
  coerceAutoroutingConfig(config?.routing);

/** A merge patch writing `patch` into it. */
export const autoroutingPatch = (patch: Partial<AutoroutingConfig>): ConfigPatch => ({
  routing: patch,
});
