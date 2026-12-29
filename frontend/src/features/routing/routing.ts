// The fetch wrapper for POST /api/routing/plan (mivnav/features/routing): a
// thin, injectable wrapper like core/routes.ts, translating the wire's lat/lon
// to GeoPoint {lng,lat} at this one seam. Request/response types are local,
// not `api.generated`'s; see the backend's routes.py for the shape.
//
// Used by the route planner (./planner/engine: "Go here" and the From/Stop/To
// list) and the route-test probe (./routeTest).

import type { components } from "../../api.generated";
import type { GeoPoint } from "../../core/chrome/geo";

type Wire = components["schemas"];
/** The line a way was timed along; only handed back to `askLeaving`. */
export type Course = Wire["CourseInfo"];

export type CheckKind = "depth" | "sounding" | "wreck" | "rock" | "obstruction" | "unsurveyed" | "bridge";

/** One thing on the chart that makes a leg one to check by eye. */
export interface CheckReason {
  /** Index of the leg, as in `checkManuallyLegs`. */
  leg: number;
  what: CheckKind;
  /** Charted depth, metres; of a bridge the clearance when closed. */
  leastM?: number;
  /** The deep end of a depth charted as a range. */
  mostM?: number;
  /** On the leg. */
  at: GeoPoint;
}

/** What one way is better at than another. */
export type WayGain = "faster" | "less_engine" | "fewer_tacks" | "less_shallow" | "less_traffic" | "less_caution" | "better_surveyed" | "shorter";

/** When the boat is where, by the wind forecast. Lists have one entry per leg. */
export interface Sailed {
  secs: number[];
  engine: boolean[];
  /** True wind there and then: knots, and degrees off the bow, starboard above
   * zero. null: beyond the forecast. */
  wind: ({ kn: number; off: number } | null)[];
  /** Tacks and gybes. */
  tacks: number;
  engineSecs: number;
  /** Knots, and whether the settings want less. */
  mostWindKn?: number;
  tooWindy: boolean;
  /** Waves higher than the settings want. */
  tooHigh?: boolean;
  /** Seconds in rough water; missing: no waves in the forecast. */
  roughSecs?: number;
  /** Currents were in the forecast. */
  currents?: boolean;
  /** The server's own note of this way, for `askLeaving`; not looked into.
   * Missing: no other departures can be asked for it. */
  course?: Course;
}

export interface PlannedWay {
  /** Only when asked for by the wind. */
  sailed?: Sailed;
  waypoints: GeoPoint[];
  distanceNm: number;
  /** As `PlanResult.approximateLegs`. */
  approximateLegs: boolean[];
  /** As `PlanResult.checkManuallyLegs`. */
  checkManuallyLegs: boolean[];
  /** Why, of each kind the worst per leg. Not in a `live` answer. */
  checkReasons: CheckReason[];
  /** What it is better at than the best way, the most telling first, and what
   * the best way is better at than it. Not on the best way itself. */
  better?: WayGain[];
  worse?: WayGain[];
}

export interface PlanResult {
  /** The real path: `[from, to]` when nothing was in the way, or a bent
   * multi-point route around charted danger — never empty. */
  waypoints: GeoPoint[];
  distanceNm: number;
  /**
   * One entry per approximate run (see `approximateLegs`) explaining why, then
   * the backend's standing caveat; see its PlanResponse docstring.
   */
  warnings: string[];
  /**
   * One entry per leg (`waypoints[i]` -> `waypoints[i + 1]`): `true` where
   * that leg is a straight-line stand-in, because an end is inside charted
   * danger, the search couldn't reach that far, or the exact per-leg re-check
   * found a hazard the grid was too coarse to see. Draw it as a warning. A
   * flagged leg can fall anywhere. All `false` is the ordinary, fully-exact
   * case.
   */
  approximateLegs: boolean[];
  /**
   * One entry per leg, same order as `approximateLegs`: `true` where that leg
   * needs a human's own judgement: it crosses charted `UNSARE` (unsurveyed)
   * water, or a `BRIDGE` this boat can't clear closed but that can open.
   * Purely informational: both are soft preferences for the search, not hard
   * hazards. `[]` (never `undefined`) when the backend sent none.
   */
  checkManuallyLegs: boolean[];
  /** As in `PlannedWay`. */
  checkReasons: CheckReason[];
  /** Other ways there, different in kind and close to this one (round an
   * island the other side), the better ones first. `[]` without any. */
  alternatives: PlannedWay[];
  /**
   * Present only when `planRoute` was called with `debug: true`: one entry per
   * search worth showing (the direct search, or each stitched leg the fine
   * search rejected), each the box it looked in and, for a rejected leg, its
   * constraint rings and search grid. `undefined` when debug wasn't asked for,
   * `[]` when there was nothing to show.
   */
  debugLegs?: DebugLeg[];
  /** Present only when `debug: true` AND the route was stitched along
   * the coarse routing-graph corridor — that corridor, before the fine
   * search refined it, so an odd bend can be told apart as the guide's
   * or the fine search's. */
  debugCoarseWaypoints?: GeoPoint[];
}

/**
 * One search's debug geometry; see `PlanResult.debugLegs`.
 *
 * Two shapes land here. The direct search contributes `bbox` + `hazardRings`
 * (`leg_debug_info`, backend). A coarse stitch leg that the fine search
 * rejected contributes the richer `find_artifact_route_debug` set: `reason`,
 * `constraintRings` by class, and `field` (the search grid raster). Every
 * field is optional; a renderer draws whatever a given leg carries.
 */
export interface DebugLeg {
  /** `(w, s, e, n)` degrees — the candidate-cell box this leg's own search
   * actually looked in. Direct-search legs only. */
  bbox?: [number, number, number, number];
  /** Every hazard ring this leg's search treated as unsafe, each a closed
   * polygon ring. Rendered as-is (no hole/fill-rule reconstruction).
   * Raster / direct-artifact legs only. */
  hazardRings?: GeoPoint[][];
  /** WHICH of the fine search's failure points fired: `"ok"` (the leg was
   * fine — a partially-recovered stitch), `"no_field"`, `"start_blocked"`,
   * `"goal_blocked"`, `"severed"` (walkable start and goal, no path
   * between), `"grid_too_large"`. `find_artifact_route_debug` legs only. */
  reason?: string;
  /** The leg's own `(from, to)` — the coarse-guide pair the fine search
   * was asked to connect. */
  from?: GeoPoint;
  to?: GeoPoint;
  /**
   * Ground metres from `from`/`to` to the cell `nearest_walkable` snapped to;
   * `null` when that end never snapped (e.g. a `start_blocked`/`goal_blocked`
   * leg's blocked end). `find_artifact_route_debug` legs only.
   */
  startSnapM?: number | null;
  goalSnapM?: number | null;
  /** Every constraint class the build produced for this leg's corridor,
   * keyed by name (`hard`, `charted_depth`, `coverage`, `depth_avoid`,
   * `depth_soft`, `unsurveyed`, `caution`, `cable`, `tss`, `preferred`,
   * `survey`, `atba`, `check_manually`), each a list of rings. */
  constraintRings?: Record<string, GeoPoint[][]>;
  /** The fine search's own cell grid — `null` when no field was built. */
  field?: DebugField | null;
}

/** The `"artifact"`/`"mivnav"` fine search's cell grid, for the debug
 * overlay — a raster of what the search could and could not cross. */
export interface DebugField {
  cols: number;
  rows: number;
  cellSizeM: number;
  /** NW, NE, SE, SW as `[lng, lat]` — MapLibre image-source corner order. */
  corners: [[number, number], [number, number], [number, number], [number, number]];
  /** `cols * rows` bytes, row-major from the NW corner — `0` open · `1`
   * hard · `2` unknown-blocked · `3` unknown-graced · `4` soft-penalised.
   * Empty when the grid was too large to serialise. */
  codes: Uint8Array;
  /** The snapped start/goal as `[col, row]`, or `null` when that endpoint
   * had no walkable cell within the grace radius. */
  startCell?: [number, number] | null;
  goalCell?: [number, number] | null;
}

/** base64 (backend `codes_b64`) → one byte per cell. */
function decodeFieldCodes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** How far a plan has got. */
export interface PlanProgress {
  /** The ways so far, the likely best first. `[]`: the last ones led nowhere. */
  ways: WaySoFar[];
}

export interface WaySoFar {
  waypoints: GeoPoint[];
  /** Every leg has passed the check against the charts. Until then the line
   * may cross anything. */
  checked: boolean;
}

const BASE = "/api/routing";
const EVENT_STREAM = "text/event-stream";

export class PlanError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PlanError";
  }
}

export type PlanFetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Is `plan` the "couldn't verify at least one leg" case rather than the
 * ordinary fully-exact route? Structured (`PlanResponse.approximate_legs`),
 * not a warning-text match. Shared by ./planner/engine/sail.ts and
 * ./routeTest's pill.
 */
export function planIsUnreachable(plan: Pick<PlanResult, "approximateLegs">): boolean {
  return plan.approximateLegs.some(Boolean);
}

/** What to call a plan with unchecked legs. When only its first or last leg
 * is one, the rest is a real route: to the water nearest an end nobody can
 * sail to. */
export function uncheckedTitle(plan: Pick<PlanResult, "approximateLegs">): string {
  const legs = plan.approximateLegs;
  return !legs.every(Boolean) && !legs.slice(1, -1).some(Boolean)
    ? "Route isn’t checked all the way"
    : "Route may cross charted danger";
}

/** A route is about to be asked for near `at`: lets the server get ready, so
 * the first plan is quick. Nothing depends on it. */
export function prepareRouting(at: GeoPoint | null, fetchImpl: PlanFetch = fetch): void {
  const body = JSON.stringify(at ? { at: { lat: at.lat, lon: at.lng } } : {});
  const headers = { "Content-Type": "application/json" };
  fetchImpl(`${BASE}/prepare`, { method: "POST", headers, body }).catch(() => {});
}

/**
 * `fetchImpl` is the seam a test drives, like `core/autopilot.ts`'s injected
 * fetch; a `mock.module` would leak across every test file in one bun run.
 */
export async function planRoute(
  from: GeoPoint,
  to: GeoPoint,
  draftM?: number,
  fetchImpl: PlanFetch = fetch,
  debug = false,
  onProgress?: (progress: PlanProgress) => void,
): Promise<PlanResult> {
  const res = await fetchImpl(`${BASE}/plan`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(onProgress ? { Accept: EVENT_STREAM } : {}),
    },
    body: JSON.stringify({
      from: { lat: from.lat, lon: from.lng },
      to: { lat: to.lat, lon: to.lng },
      ...(draftM !== undefined ? { draft_m: draftM } : {}),
      ...(debug ? { debug: true } : {}),
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new PlanError(res.status, detail || `${res.status} ${res.statusText}`);
  }
  const streamed = res.headers.get("Content-Type")?.startsWith(EVENT_STREAM);
  return planFromWire(
    streamed ? await watchPlan(res, onProgress) : ((await res.json()) as WirePlan),
  );
}

/** One leg asked of the router by the planner. */
export interface RouterQuestion {
  from: GeoPoint;
  to: GeoPoint;
  /** Metres; left out: the boat's own. */
  draftM?: number;
  mastM?: number;
  /** Quick: one way, no fallback, no second-best. */
  live?: boolean;
  /** By the wind forecast, leaving then; `speedKn` where that ends. */
  wind?: { departMs: number; speedKn: number };
}

export type NoWayKind = "end_shallow" | "start_shallow" | "no_way" | "land";

export interface RouterAnswer {
  /** The best first. Never empty. */
  ways: PlannedWay[];
  warnings: string[];
  noWay?: { kind: NoWayKind; at?: GeoPoint; depthM?: number; needM?: number };
  /** `live` was asked where only a full plan can answer. */
  liveUnavailable: boolean;
  /** Asked for by the wind, and planned without: why. */
  noWind?: string;
  /** What the router planned for, metres. */
  needM?: number;
  mastM?: number;
}

/** Ask for one leg. `onRough` gets the best line so far while it is looked for. */
export async function askRouter(
  q: RouterQuestion,
  opts: { fetch?: PlanFetch; signal?: AbortSignal; onRough?: (way: WaySoFar) => void } = {},
): Promise<RouterAnswer> {
  const res = await (opts.fetch ?? fetch)(`${BASE}/plan`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: EVENT_STREAM },
    body: JSON.stringify({
      from: { lat: q.from.lat, lon: q.from.lng },
      to: { lat: q.to.lat, lon: q.to.lng },
      ...(q.draftM !== undefined ? { draft_m: q.draftM } : {}),
      ...(q.mastM !== undefined ? { mast_m: q.mastM } : {}),
      ...(q.live ? { live: true } : {}),
      ...(q.wind && !q.live ? { depart_s: q.wind.departMs / 1000, speed_kn: q.wind.speedKn } : {}),
    }),
    signal: opts.signal,
  });
  if (!res.ok) throw new PlanError(res.status, await res.text().catch(() => ""));
  const body = res.headers.get("Content-Type")?.startsWith(EVENT_STREAM)
    ? await watchPlan(res, ({ ways }) => ways[0] && opts.onRough?.(ways[0]))
    : ((await res.json()) as WirePlan);
  const plan = planFromWire(body);
  const no = body.no_way;
  return {
    ways: [
      {
        waypoints: plan.waypoints,
        distanceNm: plan.distanceNm,
        approximateLegs: plan.approximateLegs,
        checkManuallyLegs: plan.checkManuallyLegs,
        checkReasons: plan.checkReasons,
        sailed: toSailed(body.sailing),
      },
      ...plan.alternatives,
    ],
    warnings: plan.warnings,
    noWay: no
      ? {
          kind: no.title_kind,
          at: no.at ? { lng: no.at.lon, lat: no.at.lat } : undefined,
          depthM: no.depth_m ?? undefined,
          needM: no.need_m ?? undefined,
        }
      : undefined,
    liveUnavailable: body.live_unavailable ?? false,
    noWind: body.no_wind ?? undefined,
    needM: body.need_m ?? undefined,
    mastM: body.mast_m ?? undefined,
  };
}

export interface DepthProfile {
  /** Below zero it dries. Null also when part of the line has no charted depth. */
  least: { m: number; at: GeoPoint } | null;
  endDepthM: number | null;
  /** Where the line meets land or a danger. */
  blocked: GeoPoint | null;
  /** The last point is on land. */
  land: boolean;
}

/** The charted depths along a line; of one point: how deep it is there. */
export async function depthProfile(
  points: readonly GeoPoint[],
  draftM?: number,
  opts: { fetch?: PlanFetch; signal?: AbortSignal } = {},
): Promise<DepthProfile> {
  const res = await (opts.fetch ?? fetch)(`${BASE}/profile`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      points: points.map((p) => ({ lat: p.lat, lon: p.lng })),
      ...(draftM !== undefined ? { draft_m: draftM } : {}),
    }),
    signal: opts.signal,
  });
  if (!res.ok) throw new PlanError(res.status, await res.text().catch(() => ""));
  const body = (await res.json()) as {
    least: { depth_m: number; at: WirePoint } | null;
    end_depth_m: number | null;
    blocked?: WirePoint | null;
    unknown?: boolean;
    land?: boolean;
  };
  const at = (p: WirePoint): GeoPoint => ({ lng: p.lon, lat: p.lat });
  return {
    least: body.least && !body.unknown ? { m: body.least.depth_m, at: at(body.least.at) } : null,
    endDepthM: body.end_depth_m ?? null,
    blocked: body.blocked ? at(body.blocked) : null,
    land: body.land ?? false,
  };
}

/** The same trip, leaving at another time. */
export interface LeavingTime {
  /** Under way and the stays together. */
  secs: number;
  engineSecs: number;
  tacks: number;
  mostWindKn: number | null;
  tooWindy: boolean;
  tooHigh?: boolean;
  /** Seconds in rough water. */
  roughSecs?: number;
}

export interface LeavingQuestion {
  /** The chosen way of each leg, and the stay at the stop after it. */
  legs: readonly { course: Course; stayS: number }[];
  /** Unix seconds, at most 64. */
  departsS: readonly number[];
  speedKn: number;
  /** False: at once, but only roughly right, and the tacks far too many. */
  careful: boolean;
}

/** How a trip would go at other departures; null: beyond the forecast. */
export async function askLeaving(
  q: LeavingQuestion,
  opts: { fetch?: PlanFetch; signal?: AbortSignal } = {},
): Promise<{ times: (LeavingTime | null)[]; noWind: string | null }> {
  const res = await (opts.fetch ?? fetch)(`${BASE}/leaving`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      legs: q.legs.map((l) => ({ course: l.course, stay_s: l.stayS })),
      departs_s: [...q.departsS],
      speed_kn: q.speedKn,
      careful: q.careful,
    } satisfies Wire["LeavingRequest"]),
    signal: opts.signal,
  });
  if (!res.ok) throw new PlanError(res.status, await res.text().catch(() => ""));
  const body = (await res.json()) as Wire["LeavingResponse"];
  return {
    times: body.times.map((t) => t && { secs: t.seconds, engineSecs: t.engine_s, tacks: t.tacks, mostWindKn: t.most_wind_kn ?? null, tooWindy: t.too_windy, tooHigh: t.too_high, roughSecs: t.most_wave_m == null ? undefined : t.rough_s }),
    noWind: body.no_wind ?? null,
  };
}

/** Degrees; west of the date line `west` is the larger one. */
export interface Box {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** Tenths; `MISSING` where the forecast has none. By time, row (the south
 * first), column. */
export interface ForecastGrid {
  madeMs: number;
  west: number;
  south: number;
  dlon: number;
  dlat: number;
  nx: number;
  ny: number;
  timesMs: number[];
  /** m/s, towards the east and the north. */
  u: Int16Array;
  v: Int16Array;
  gust: Int16Array | null;
  /** Metres and °C. */
  wave: Int16Array | null;
  temp: Int16Array | null;
}

function decodeTenths(b64: string): Int16Array {
  const bytes = decodeFieldCodes(b64);
  const view = new DataView(bytes.buffer);
  const out = new Int16Array(bytes.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

export async function fetchForecast(
  box: Box,
  opts: { fetch?: PlanFetch; signal?: AbortSignal } = {},
): Promise<{ forecast: ForecastGrid | null; noWind: string | null }> {
  const q = (["west", "south", "east", "north"] as const).map((k) => `${k}=${box[k].toFixed(3)}`).join("&");
  const res = await (opts.fetch ?? fetch)(`${BASE}/forecast?${q}`, { signal: opts.signal });
  if (!res.ok) throw new PlanError(res.status, await res.text().catch(() => ""));
  const body = (await res.json()) as Wire["ForecastResponse"];
  const f = body.forecast;
  if (!f) return { forecast: null, noWind: body.no_wind ?? null };
  const { west, south, dlon, dlat, nx, ny } = f;
  const list = (s: string | null | undefined): Int16Array | null => (s ? decodeTenths(s) : null);
  return {
    forecast: { madeMs: (f.made_s ?? 0) * 1000, west, south, dlon, dlat, nx, ny, timesMs: f.times.map((t) => t * 1000), u: decodeTenths(f.u), v: decodeTenths(f.v), gust: list(f.gust), wave: list(f.wave), temp: list(f.temp) },
    noWind: body.no_wind ?? null,
  };
}

type WirePoint = { lat: number; lon: number };

interface WireReason {
  leg: number;
  what: CheckKind;
  least_m?: number | null;
  most_m?: number | null;
  at: WirePoint;
}

interface WireSailing {
  legs: { seconds: number; engine: boolean; wind_kn?: number | null; wind_off?: number | null }[];
  tacks: number;
  engine_s: number;
  most_wind_kn?: number | null;
  too_windy?: boolean;
  too_high?: boolean;
  rough_s?: number;
  waves?: boolean;
  currents?: boolean;
  course?: Course | null;
}

interface WirePlan {
  sailing?: WireSailing | null;
  no_wind?: string | null;
  waypoints: WirePoint[];
  distance_nm: number;
  warnings: string[];
  approximate_legs: boolean[];
  check_manually_legs: boolean[];
  check_reasons?: WireReason[];
  no_way?: { title_kind: NoWayKind; at?: WirePoint | null; depth_m?: number | null; need_m?: number | null } | null;
  live_unavailable?: boolean | null;
  need_m?: number | null;
  mast_m?: number | null;
  alternatives?: {
    waypoints: WirePoint[];
    distance_nm: number;
    approximate_legs: boolean[];
    check_manually_legs?: boolean[];
    check_reasons?: WireReason[];
    sailing?: WireSailing | null;
    better?: WayGain[];
    worse?: WayGain[];
  }[];
  debug_legs:
    | {
        bbox?: [number, number, number, number];
        hazard_rings?: [number, number][][];
        reason?: string;
        from?: [number, number];
        to?: [number, number];
        start_snap_m?: number | null;
        goal_snap_m?: number | null;
        constraint_rings?: Record<string, [number, number][][]>;
        field?: {
          cols: number;
          rows: number;
          cell_size_m: number;
          corners: [number, number][];
          codes_b64: string;
          start_cell?: [number, number] | null;
          goal_cell?: [number, number] | null;
        } | null;
      }[]
    | null;
  debug_coarse_waypoints: [number, number][] | null;
}

type WirePiece =
  | { kind: "ways"; ways: { waypoints: WirePoint[]; checked: boolean }[] }
  | { kind: "done"; plan: WirePlan }
  | { kind: "error"; status: number; detail: string };

const toPoints = (points: readonly WirePoint[]): GeoPoint[] =>
  points.map((w) => ({ lng: w.lon, lat: w.lat }));

const toSailed = (s: WireSailing | null | undefined): Sailed | undefined =>
  s
    ? {
        secs: s.legs.map((l) => l.seconds),
        engine: s.legs.map((l) => l.engine),
        wind: s.legs.map((l) => (l.wind_kn == null || l.wind_off == null ? null : { kn: l.wind_kn, off: l.wind_off })),
        tacks: s.tacks,
        engineSecs: s.engine_s,
        mostWindKn: s.most_wind_kn ?? undefined,
        tooWindy: s.too_windy ?? false,
        tooHigh: s.too_high ?? false,
        roughSecs: s.waves ? (s.rough_s ?? 0) : undefined,
        currents: s.currents ?? false,
        ...(s.course ? { course: s.course } : {}),
      }
    : undefined;

/** An older server gives none. */
const toReasons = (reasons: readonly WireReason[] = []): CheckReason[] =>
  reasons.map((r) => ({
    leg: r.leg,
    what: r.what,
    leastM: r.least_m ?? undefined,
    mostM: r.most_m ?? undefined,
    at: { lng: r.at.lon, lat: r.at.lat },
  }));

/** Read a streamed plan (the backend's `plan_route`) to its end. */
async function watchPlan(
  res: Response,
  onProgress?: (progress: PlanProgress) => void,
): Promise<WirePlan> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new PlanError(0, "the connection to the router was lost");
    const events = (rest + decoder.decode(value, { stream: true })).split("\n\n");
    rest = events.pop()!;
    for (const event of events) {
      const piece = JSON.parse(event.replace(/^data: /, "")) as WirePiece;
      if (piece.kind === "done") return piece.plan;
      if (piece.kind === "error") throw new PlanError(piece.status, piece.detail);
      onProgress?.({
        ways: piece.ways.map((w) => ({ waypoints: toPoints(w.waypoints), checked: w.checked })),
      });
    }
  }
}

function planFromWire(body: WirePlan): PlanResult {
  const ringsToPts = (rings: [number, number][][]): GeoPoint[][] =>
    rings.map((ring) => ring.map(([lng, lat]) => ({ lng, lat })));
  return {
    waypoints: toPoints(body.waypoints),
    distanceNm: body.distance_nm,
    warnings: body.warnings,
    approximateLegs: body.approximate_legs,
    // A response without `check_manually_legs` still yields an array: every
    // consumer indexes it.
    checkManuallyLegs: body.check_manually_legs ?? [],
    checkReasons: toReasons(body.check_reasons),
    alternatives: (body.alternatives ?? []).map((way) => ({
      waypoints: toPoints(way.waypoints),
      distanceNm: way.distance_nm,
      approximateLegs: way.approximate_legs,
      checkManuallyLegs: way.check_manually_legs ?? [],
      checkReasons: toReasons(way.check_reasons),
      sailed: toSailed(way.sailing),
      better: way.better ?? [],
      worse: way.worse ?? [],
    })),
    debugLegs: body.debug_legs?.map((leg) => ({
      bbox: leg.bbox,
      hazardRings: leg.hazard_rings ? ringsToPts(leg.hazard_rings) : undefined,
      reason: leg.reason,
      from: leg.from ? { lng: leg.from[0], lat: leg.from[1] } : undefined,
      to: leg.to ? { lng: leg.to[0], lat: leg.to[1] } : undefined,
      startSnapM: leg.start_snap_m,
      goalSnapM: leg.goal_snap_m,
      constraintRings: leg.constraint_rings
        ? Object.fromEntries(
            Object.entries(leg.constraint_rings).map(([k, rings]) => [k, ringsToPts(rings)]),
          )
        : undefined,
      field:
        leg.field == null
          ? leg.field
          : {
              cols: leg.field.cols,
              rows: leg.field.rows,
              cellSizeM: leg.field.cell_size_m,
              corners: leg.field.corners as DebugField["corners"],
              codes: decodeFieldCodes(leg.field.codes_b64),
              startCell: leg.field.start_cell ?? null,
              goalCell: leg.field.goal_cell ?? null,
            },
    })),
    debugCoarseWaypoints: body.debug_coarse_waypoints?.map(([lng, lat]) => ({ lng, lat })),
  };
}
