// Shared building blocks of the style generator: add-layer plumbing type and
// settings-independent expressions used by the per-class modules. S57Object.cpp
// and RenderHelper.cpp are files of ochartsng (GPLv2).

import type { ExpressionSpecification, LayerSpecification } from "maplibre-gl";

/**
 * A style layer without its source wiring; the per-chart-set generator fills in
 * source/source-layer. Omit must distribute over the LayerSpecification union,
 * or the type collapses to the properties common to all layer kinds (losing
 * filter, layout variants, …).
 */
export type ChartLayer = LayerSpecification extends infer L
  ? L extends LayerSpecification
    ? Omit<L, "source" | "source-layer">
    : never
  : never;

/**
 * S-52 draw-order bands, bottom to top (chartStyle.ts `buildStyle` sorts on
 * these). Values are ordinals, not S-52 DPRI numbers: symbols are hoisted above
 * all lines/fills regardless of DPRI.
 */
export const PRIO = {
  NODATA: 0,
  GROUP1: 1,
  /** SY(LNDARE01) */
  LAND_POINT: 2,
  HAZARD_FILL: 3,
  TSS_FILL: 4,
  INDUSTRIAL_FILL: 5,
  LNDMRK_FILL: 6,
  RESTRICTED_BOUNDARY: 7,
  INDUSTRIAL_BOUNDARY: 8,
  LNDMRK_BOUNDARY: 9,
  HAZARD_LINE: 10,
  CABLE_PIPELINE_LINE: 11,
  TSS_LINE: 12,
  WATERWAY_LINE: 13,
  SBDARE_LINE: 14,
  STATION_LINE: 15,
  CONTOUR: 16,
  SOUNDING: 17,
  COASTLINE: 18,
  LAND_LINE: 19,
  SYM_SEAARE: 20,
  SYM_RESTRICTED: 21,
  SYM_INDUSTRIAL: 22,
  SYM_LNDMRK: 23,
  SYM_SBDARE: 24,
  SYM_HAZARD: 25,
  SYM_CABLE_PIPELINE: 26,
  SYM_STATIONS: 27,
  SYM_TOPMAR: 28,
  SYM_DAYMAR: 29,
  SYM_ATON: 30,
  /** Topmost charted content. */
  SYM_LIGHTS: 31,
  /** The debug view for unstyled MVT layers, above everything. */
  DEBUG: 32,
} as const;

export type Prio = (typeof PRIO)[keyof typeof PRIO];

/** A style layer tagged with the draw-order band it belongs to. `buildStyle`
 * sorts on `prio`; nothing else may depend on emission order. */
export interface PrioritizedLayer {
  prio: Prio;
  layer: LayerSpecification;
}

/**
 * Emit `layer` in draw-order band `prio`, bound to MVT source-layer
 * `sourceLayer`. The generator ANDs the SCAMIN gate (`scaminVisible`) into
 * every layer's filter; `scaminExempt` is an extra bypass condition, for S-52
 * conditional procedures promoting a feature to DISPLAYBASE per user setting,
 * which tiles can't bake.
 */
export type AddLayer = (
  prio: Prio,
  sourceLayer: string,
  layer: ChartLayer,
  scaminExempt?: ExpressionSpecification,
) => void;

/**
 * Must name a self-hosted fontstack under `public/fonts/` (GLYPHS_URL in
 * chartStyle.ts), so labels work offline. `Noto Sans Medium` is OFL.
 */
export const TEXT_FONT = ["Noto Sans Medium"];

/**
 * Alpha of the chart's land-area fills when `showOsmOnLand` is on. Here (not in
 * chartStyle.ts) so lndmrk.ts and industrial.ts can share it without an import
 * cycle; the reason for the number is on chartStyle.ts's re-export.
 */
export const LAND_WASH_OPACITY = 0.35;

/**
 * The lighter wash for LNDMRK's and SILTNK/PRDARE's `AC(CHBRN)` fills under
 * `showOsmOnLand`. Lighter than LAND_WASH_OPACITY because they sit on land that
 * is already washed, where 0.35 is still a dominant brown block. Their boundary
 * stays opaque, so the chart still draws the extent.
 */
export const LAND_FEATURE_WASH_OPACITY = 0.15;

export const poly: ExpressionSpecification = ["==", ["geometry-type"], "Polygon"];
export const line: ExpressionSpecification = ["==", ["geometry-type"], "LineString"];
export const point: ExpressionSpecification = ["==", ["geometry-type"], "Point"];

/**
 * Whole-feature low positional accuracy: derived `quapos` in [2, 10)
 * (QUALIN01/QUAPNT01; absence means accurate).
 */
export const lowacc: ExpressionSpecification = [
  "all",
  ["has", "quapos"],
  [">=", ["get", "quapos"], 2],
  ["<", ["get", "quapos"], 10],
];

/**
 * Map scale denominator at zoom z for a 256 px tile, the OSM/OGC convention
 * chartcore's cell zoom assignment uses. Not the scale anything is drawn at;
 * see {@link RENDER_SCALE_DENOM_Z0}.
 */
export const SCALE_DENOM_Z0 = 559_082_264;

/**
 * Half {@link SCALE_DENOM_Z0}: MapLibre renders 512px tiles, not 256px. Mirrors
 * chartcore's own constant bit-for-bit.
 */
export const RENDER_SCALE_DENOM_Z0 = SCALE_DENOM_Z0 / 2;

/**
 * S-52 SCAMIN (S57Object.cpp:659), biased by `B`. The same rule the backend's
 * `drop_scamin_hidden` hard-drops by, needed here only for the overzoom case
 * the server can't cover.
 */
export function scaminVisible(chartDetail: ScaminBias | number = 1): ExpressionSpecification {
  return [
    "any",
    ["!", ["has", "scamin"]],
    ["<=", ["/", RENDER_SCALE_DENOM_Z0, ["^", 2, ["zoom"]]], scaminLimit(chartDetail)],
  ];
}

/**
 * The SCAMIN bias, in the two independent parts the backend keeps it in
 * (`ocharts.chart_detail` / `chart_detail_spread` / `chart_detail_anchor`).
 * Mirrors chartcore's `mvt::ScaminBias`; see {@link effectiveScamin}.
 */
export interface ScaminBias {
  /** `B`: uniform multiplier on every gate. A pure offset in turn-on zoom. */
  detail: number;
  /** `k`: power-law exponent about `anchor`. Changes the turn-on spacing. */
  spread: number;
  /** `A`: the scale the spread pivots about; inert at `spread === 1`. */
  anchor: number;
}

/** Default anchor `A`: 1:350 000, the coarse end of the IHO Coastal band.
 * Mirrors chartcore's `DEFAULT_SCAMIN_ANCHOR` / the backend's
 * `DEFAULT_CHART_DETAIL_ANCHOR`. */
export const DEFAULT_SCAMIN_ANCHOR = 350_000;

/** The neutral bias: a no-op on every gate. */
export const NEUTRAL_SCAMIN_BIAS: ScaminBias = {
  detail: 1,
  spread: 1,
  anchor: DEFAULT_SCAMIN_ANCHOR,
};

/** Accept either the full bias or a bare `chartDetail` number (`B` alone). */
export function toScaminBias(bias: ScaminBias | number = 1): ScaminBias {
  return typeof bias === "number" ? { ...NEUTRAL_SCAMIN_BIAS, detail: bias } : bias;
}

/**
 * `A·(scamin/A)^k·B`. Mirrors chartcore's `ScaminBias::effective` bit-for-bit:
 * any drift leaves features the server sends and the client hides, or the
 * reverse.
 */
export function effectiveScamin(scamin: number, bias: ScaminBias): number {
  if (bias.spread === 1) return scamin * bias.detail;
  return bias.anchor * Math.pow(scamin / bias.anchor, bias.spread) * bias.detail;
}

/**
 * {@link effectiveScamin} as an expression over `["get","scamin"]`: the limit
 * half of {@link scaminVisible}. The neutral bias emits the bare
 * `["get","scamin"]`.
 */
export function scaminLimit(bias: ScaminBias | number = 1): ExpressionSpecification {
  const { detail, spread, anchor } = toScaminBias(bias);
  const warped: ExpressionSpecification =
    spread === 1 ? ["get", "scamin"] : ["*", anchor, ["^", ["/", ["get", "scamin"], anchor], spread]];
  return detail === 1 ? warped : ["*", warped, detail];
}

/** `attr` present and in `codes` (the has-guard keeps `match` from
 * evaluation errors on absent attributes). */
export function matchIn(attr: string, codes: number[]): ExpressionSpecification {
  return ["all", ["has", attr], ["match", ["get", attr], codes, true, false]];
}

/**
 * Unicode subscript digits U+2080-U+2089, indexed by value. Present in the
 * committed offline glyph range `public/fonts/Noto Sans Medium/8192-8447.pbf`.
 */
const SUBSCRIPT_DIGITS = ["₀", "₁", "₂", "₃", "₄", "₅", "₆", "₇", "₈", "₉"] as const;

/**
 * `fract` (a 0-9 expression) → its Unicode subscript-digit string, via `match`:
 * the expression language has no digit-to-codepoint arithmetic.
 */
function subscriptDigit(fract: ExpressionSpecification): ExpressionSpecification {
  const cases = SUBSCRIPT_DIGITS.flatMap((s, i) => [i, s]);
  return ["match", fract, ...cases, ""] as unknown as ExpressionSpecification;
}

/**
 * Metric sounding text: metres plus one decimetre digit below 31 m, nonzero
 * only (RenderHelper.cpp:32-56 threshold). `v10 = round(v*10)` avoids the
 * reference's float truncation (5.96 must render 6, not 5.9). Subscript digit,
 * not a font-size drop: `text-field` has no per-character size.
 */
export function soundingText(depth: ExpressionSpecification): ExpressionSpecification {
  const v: ExpressionSpecification = ["abs", depth]; // drying heights → magnitude
  const v10: ExpressionSpecification = ["round", ["*", v, 10]];
  const int_: ExpressionSpecification = ["floor", ["/", v10, 10]];
  const fract: ExpressionSpecification = ["%", v10, 10];
  const showFract: ExpressionSpecification = ["all", ["<", v, 31], ["!=", fract, 0]];
  const withFract: ExpressionSpecification = [
    "concat",
    ["to-string", int_],
    subscriptDigit(fract),
  ];
  return ["case", showFract, withFract, ["to-string", int_]];
}
